import { createHash } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import {
  gitLabFeedDeliveries,
  gitLabFeedSnapshot,
  type GitLabFeedDelivery
} from '../../gitlab/triage/gitlab-project-contract'
import type { GitLabTriageEvent } from '../../gitlab/triage/gitlab-triage-event'
import type { GitLabTriageBotConfig } from './gitlab-triage-bot-config'
import type { GitLabBotDecision } from './gitlab-triage-bot-store'
import type { GitLabTriageBotRemote } from './gitlab-triage-bot-store-ops'
import { GITLAB_ISSUE_RULE_VERSION } from './gitlab-issue-rules'
import { decideGitLabIssueStages } from './gitlab-issue-stages'
import { GITLAB_ISSUE_EXTRACTION_REVISION } from './gitlab-issue-extraction'
import type { GitLabTriageBotInference } from './gitlab-triage-bot-inference'

async function read(config: GitLabTriageBotConfig, route: string, signal: AbortSignal) {
  const response = await fetch(`${config.feedUrl}/${route}`, {
    headers: { Authorization: `Bearer ${config.consumerToken}` },
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(38_000)])
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`Connector read returned HTTP ${response.status}`)
  }
  const body: unknown = await response.json()
  return body
}

function assertProject(
  config: GitLabTriageBotConfig,
  result: { streamId: string; projectId: number }
): void {
  if (result.streamId !== config.hookId || result.projectId !== config.projectId) {
    throw new Error('Connector returned data from another project')
  }
}

async function evaluate(
  config: GitLabTriageBotConfig,
  event: GitLabTriageEvent,
  signal: AbortSignal,
  inference: GitLabTriageBotInference,
  previous: string | null = null
): Promise<GitLabBotDecision | null> {
  const bot = inference(config.botId)
  if (!bot) {
    return null
  }
  const note = event.kind === 'note' ? `?note=${event.noteId}` : ''
  const result = gitLabFeedSnapshot.parse(
    await read(config, `issues/${event.issueIid}${note}`, signal)
  )
  assertProject(config, result)
  const { evidence } = result
  if ('skipped' in evidence) {
    return {
      snapshot: null,
      decision: { status: 'skipped', reason: evidence.skipped }
    }
  }
  if (evidence.context.issue.iid !== event.issueIid) {
    throw new Error('Connector returned evidence from another Issue')
  }
  const { policy } = config
  const labels = new Set([
    ...Object.values(policy.typeLabels),
    ...policy.areaLabels.map(({ labelId }) => labelId)
  ])
  const input = {
    ...evidence,
    availableLabels: evidence.availableLabels.filter(({ id }) => labels.has(id)),
    context: { ...evidence.context, policy }
  }
  const snapshot = createHash('sha256')
    .update(
      JSON.stringify({
        launch: bot.launch,
        rules: GITLAB_ISSUE_RULE_VERSION,
        extraction: GITLAB_ISSUE_EXTRACTION_REVISION,
        input
      })
    )
    .digest('hex')
  const active = () => inference(config.botId) !== null
  if (snapshot === previous || !active()) {
    return null
  }
  const response = await bot.assess(input, signal, active)
  const decision = decideGitLabIssueStages(input, response)
  return { decision, snapshot: decision.status === 'manual_review' ? null : snapshot }
}

export async function previewGitLabTriage(
  config: GitLabTriageBotConfig,
  issueIid: number,
  signal: AbortSignal,
  inference: GitLabTriageBotInference
) {
  const result = await evaluate(
    config,
    { kind: 'issue', issueIid, action: 'update' },
    signal,
    inference
  )
  if (!result) {
    throw new Error('The bound GitLab triage Bot must be enabled and available on this Host')
  }
  return { botId: config.botId, issueIid, mode: 'dry_run', decision: result.decision }
}

export function startGitLabTriageBots(
  store: GitLabTriageBotRemote,
  configs: readonly GitLabTriageBotConfig[],
  options: {
    inference: GitLabTriageBotInference
    report?: (
      config: GitLabTriageBotConfig,
      delivery: GitLabFeedDelivery,
      result: GitLabBotDecision
    ) => Promise<void>
  }
): () => Promise<void> {
  const stop = new AbortController()
  const { signal } = stop

  async function run(config: GitLabTriageBotConfig): Promise<void> {
    let unavailable = false
    while (!signal.aborted) {
      try {
        if (options.inference(config.botId)) {
          let cursor = await store.cursor(config)
          const feed = gitLabFeedDeliveries.parse(
            await read(config, `events?after=${cursor}`, signal)
          )
          assertProject(config, feed)
          for (const delivery of feed.deliveries) {
            signal.throwIfAborted()
            if (!options.inference(config.botId) || delivery.sequence <= cursor) {
              break
            }
            const prior = await store.snapshot(config, delivery.event.issueIid)
            const result = await evaluate(config, delivery.event, signal, options.inference, prior)
            signal.throwIfAborted()
            if (!options.inference(config.botId)) {
              break
            }
            const ignoredNote =
              result?.decision.status === 'skipped' &&
              ['note_not_found', 'note_not_visible'].includes(result.decision.reason)
            if (!(await store.complete(config, cursor, delivery, ignoredNote ? null : result))) {
              break
            }
            cursor = delivery.sequence
            if (result && result.decision.status !== 'skipped') {
              await options.report?.(config, delivery, result).catch(() => {
                console.warn(
                  '[gitlab-triage-bot] result saved, but could not report it to the Bot chat'
                )
              })
            }
          }
        }
        unavailable = false
      } catch {
        if (!signal.aborted && !unavailable) {
          unavailable = true
          console.warn('[gitlab-triage-bot] could not process a delivery; it will retry')
        }
      }
      await wait(3_000, undefined, { signal, ref: false }).catch(() => undefined)
    }
  }

  const workers = configs.map(run)
  return async () => {
    stop.abort()
    await Promise.all(workers)
  }
}
