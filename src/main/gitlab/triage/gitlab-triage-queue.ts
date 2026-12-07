import { createHash } from 'node:crypto'
import { readGitLabTriageContext } from './gitlab-triage-context'
import { GitLabTriageReadError } from './gitlab-project-reads'
import { decideGitLabTriage } from './gitlab-triage-decision'
import type { GitLabTriageInbox } from './gitlab-triage-inbox'
import {
  analyzeGitLabTriage,
  GitLabTriageModelUnavailable,
  type GitLabTriageModel
} from '../../bots/gitlab-triage/gitlab-triage-model'
import type { GitLabTriageCompletion, GitLabTriageWork } from './gitlab-triage-work'
import type { GitLabTriageAction } from './gitlab-triage-writeback-store'
import type { GitLabTriageDatabase } from './gitlab-triage-database'

export type { GitLabTriageModel }
type Work = NonNullable<GitLabTriageWork>
type QueueStore =
  | Pick<GitLabTriageInbox, 'nextWork' | 'completeWork'>
  | Pick<GitLabTriageDatabase, 'nextWork' | 'completeWork'>

type Writeback = {
  nextAction: GitLabTriageInbox['nextAction']
  process: (action: GitLabTriageAction, signal: AbortSignal) => Promise<void>
}

function failureReason(error: unknown): string {
  if (error instanceof GitLabTriageModelUnavailable) {
    return 'model_unavailable'
  }
  if (error instanceof GitLabTriageReadError && (error.status === 401 || error.status === 403)) {
    return 'gitlab_access_denied'
  }
  return 'gitlab_context_unavailable'
}

function retryable(error: unknown, work: Work): boolean {
  return (
    error instanceof GitLabTriageModelUnavailable ||
    (error instanceof GitLabTriageReadError &&
      (error.status === null ||
        error.status === 429 ||
        error.status >= 500 ||
        (error.status === 404 && work.event.kind === 'note')))
  )
}

async function evaluate(
  model: GitLabTriageModel,
  work: Work,
  readToken: (sealed: string) => string,
  signal: AbortSignal
): Promise<GitLabTriageCompletion> {
  let token: string
  try {
    token = readToken(work.sealedProjectToken)
  } catch {
    return {
      state: 'settled',
      result: {
        snapshot: null,
        decision: { status: 'manual_review', reason: 'credential_unavailable' }
      }
    }
  }
  try {
    const input = await readGitLabTriageContext({ ...work, token }, work.event, work.policy, signal)
    if (input.skipped) {
      return {
        state: 'settled',
        result: { snapshot: null, decision: { status: 'skipped', reason: input.skipped } }
      }
    }
    const { context, witness, assignedLabels, availableLabels } = input
    const legacyInput = { context, witness, assignedLabels, availableLabels }
    const snapshot = createHash('sha256')
      .update(
        JSON.stringify({
          model,
          input: legacyInput,
          authorizationAfter: work.authorizationAfter
        })
      )
      .digest('hex')
    if (snapshot === work.snapshot) {
      return { state: 'settled' }
    }
    const decision = decideGitLabTriage(
      await analyzeGitLabTriage(model, input.context, signal),
      input.context,
      input.assignedLabels,
      input.availableLabels
    )
    return {
      state: 'settled',
      result: {
        snapshot: decision.status === 'manual_review' ? null : snapshot,
        decision,
        witness: input.witness
      }
    }
  } catch (error) {
    if (signal.aborted) {
      throw error
    }
    if (work.attempts < 2 && retryable(error, work)) {
      return { state: 'retry', retryAt: Date.now() + 1_000 * 5 ** work.attempts }
    }
    return {
      state: 'settled',
      result: {
        snapshot: null,
        decision: { status: 'manual_review', reason: failureReason(error) }
      }
    }
  }
}

export function createGitLabTriageQueue(
  store: QueueStore,
  model: GitLabTriageModel,
  readToken: (sealed: string) => string,
  options: { writeback?: Writeback } = {}
) {
  const { writeback } = options
  const stop = new AbortController()
  let pending = false
  let drain: Promise<void> | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  const schedule = (delay: number): void => {
    clearTimeout(retry)
    retry = setTimeout(wake, delay)
    retry.unref()
  }

  async function processPending(): Promise<void> {
    while (!stop.signal.aborted) {
      pending = false
      const work = await store.nextWork()
      if (stop.signal.aborted) {
        return
      }
      if (work && work.retryAt <= Date.now()) {
        const completion = await evaluate(model, work, readToken, stop.signal)
        if (!stop.signal.aborted) {
          await store.completeWork(work, completion)
        }
        continue
      }
      const action = writeback ? await writeback.nextAction() : null
      if (stop.signal.aborted) {
        return
      }
      if (writeback && action && action.retryAt <= Date.now()) {
        await writeback.process(action, stop.signal)
        continue
      }
      const next = Math.min(work?.retryAt ?? Infinity, action?.retryAt ?? Infinity)
      if (Number.isFinite(next)) {
        schedule(Math.max(0, next - Date.now()))
      }
      return
    }
  }

  function wake(): void {
    if (stop.signal.aborted) {
      return
    }
    clearTimeout(retry)
    pending = true
    drain ??= processPending()
      .catch(() => {
        if (!stop.signal.aborted) {
          schedule(1_000)
        }
      })
      .finally(() => {
        drain = undefined
        if (pending) {
          wake()
        }
      })
  }

  return {
    wake,
    stop: async () => {
      stop.abort()
      clearTimeout(retry)
      await drain
    }
  }
}
