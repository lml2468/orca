import { createHash } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import {
  gitLabFeedDeliveries,
  gitLabFeedSnapshot
} from '../../gitlab/triage/gitlab-project-contract'
import type { GitLabTriageEvent } from '../../gitlab/triage/gitlab-triage-event'
import type { GitLabTriageBotConfig } from './gitlab-triage-bot-config'
import type { GitLabBotDecision, GitLabBotWork } from './gitlab-triage-bot-store'
import type { GitLabTriageBotRemote } from './gitlab-triage-bot-store-ops'
import { GITLAB_ISSUE_RULE_VERSION } from './gitlab-issue-rules'
import { decideGitLabIssueStages } from './gitlab-issue-stages'
import { GITLAB_ISSUE_EXTRACTION_REVISION } from './gitlab-issue-extraction'
import type { GitLabTriageBotInference } from './gitlab-triage-bot-inference'
import { gitLabTriageReportText } from './gitlab-triage-bot-report'

class ConnectorReadError extends Error {
  constructor(readonly status: number) {
    super(`Connector read returned HTTP ${status}`)
  }
}

const MAX_CONCURRENT_ASSESSMENTS = 4

async function read(config: GitLabTriageBotConfig, route: string, signal: AbortSignal) {
  const response = await fetch(`${config.feedUrl}/${route}`, {
    headers: { Authorization: `Bearer ${config.consumerToken}` },
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(38_000)])
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new ConnectorReadError(response.status)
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
    report?: (config: GitLabTriageBotConfig, deliveryId: string, text: string) => Promise<void>
  }
): () => Promise<void> {
  const stop = new AbortController()
  const { signal } = stop
  const assessments = new Set<Promise<void>>()

  const active = (config: GitLabTriageBotConfig) => options.inference(config.botId) !== null
  const retryDelay = (attempts: number) => 3_000 * 2 ** Math.min(attempts, 6)
  async function poll(
    config: GitLabTriageBotConfig,
    operation: string,
    step: () => Promise<boolean>
  ): Promise<void> {
    let unavailable = false
    while (!signal.aborted) {
      try {
        const progressed = active(config) && (await step())
        unavailable = false
        if (progressed) {
          continue
        }
      } catch (error) {
        if (!signal.aborted && !unavailable) {
          unavailable = true
          console.warn('[gitlab-triage-bot] operation will retry', {
            projectId: config.projectId,
            operation,
            status: error instanceof ConnectorReadError ? error.status : undefined
          })
        }
      }
      await wait(3_000, undefined, { signal, ref: false }).catch(() => undefined)
    }
  }

  async function takeDeliveries(config: GitLabTriageBotConfig) {
    const cursor = await store.cursor(config)
    const feed = gitLabFeedDeliveries.parse(await read(config, `events?after=${cursor}`, signal))
    assertProject(config, feed)
    signal.throwIfAborted()
    return (
      feed.deliveries.length > 0 &&
      active(config) &&
      (await store.accept(config, cursor, feed.deliveries))
    )
  }

  async function assessDelivery(config: GitLabTriageBotConfig, delivery: GitLabBotWork) {
    const prior = await store.snapshot(config, delivery.event.issueIid)
    let result: GitLabBotDecision | null
    try {
      result = await evaluate(config, delivery.event, signal, options.inference, prior)
    } catch (error) {
      signal.throwIfAborted()
      if (!active(config)) {
        return
      }
      if (error instanceof ConnectorReadError && (error.status === 401 || error.status === 403)) {
        throw error
      }
      const retryAt = delivery.attempts < 3 ? Date.now() + retryDelay(delivery.attempts) : null
      await store.failDelivery(config, delivery, {
        reason:
          error instanceof ConnectorReadError
            ? `connector_http_${error.status}`
            : 'assessment_failed',
        retryAt
      })
      if (retryAt === null) {
        console.warn('[gitlab-triage-bot] assessment requires a manual retry', {
          projectId: config.projectId,
          issueIid: delivery.event.issueIid,
          sequence: delivery.sequence
        })
      }
      return
    }
    signal.throwIfAborted()
    if (!active(config)) {
      return
    }
    const ignoredNote =
      result?.decision.status === 'skipped' &&
      ['note_not_found', 'note_not_visible'].includes(result.decision.reason)
    const report =
      options.report && result && result.decision.status !== 'skipped'
        ? gitLabTriageReportText(config, delivery.event.issueIid, result.decision)
        : null
    await store.complete(config, delivery, ignoredNote ? null : result, report)
  }

  function runAssessments(config: GitLabTriageBotConfig) {
    const issueIids = new Set<number>()
    let retryAt = 0
    return poll(config, 'assessment', async () => {
      const now = Date.now()
      if (assessments.size >= MAX_CONCURRENT_ASSESSMENTS || now < retryAt) {
        return false
      }
      const delivery = await store.nextDelivery(config, now, [...issueIids])
      if (!delivery || !active(config) || assessments.size >= MAX_CONCURRENT_ASSESSMENTS) {
        return false
      }
      signal.throwIfAborted()
      const { issueIid } = delivery.event
      issueIids.add(issueIid)
      const running = assessDelivery(config, delivery)
        .catch((error: unknown) => {
          if (!signal.aborted && Date.now() >= retryAt) {
            retryAt = Date.now() + 3_000
            console.warn('[gitlab-triage-bot] assessment worker will retry', {
              projectId: config.projectId,
              status: error instanceof ConnectorReadError ? error.status : undefined
            })
          }
        })
        .finally(() => {
          assessments.delete(running)
          issueIids.delete(issueIid)
        })
      assessments.add(running)
      return true
    })
  }

  async function sendNotification(
    config: GitLabTriageBotConfig,
    report: NonNullable<typeof options.report>
  ) {
    const notification = await store.nextNotification(config, Date.now())
    if (!notification) {
      return false
    }
    signal.throwIfAborted()
    let retryAt: number | null = null
    try {
      await report(config, notification.deliveryId, notification.body)
    } catch {
      retryAt = Date.now() + retryDelay(notification.attempts)
    }
    await store.finishNotification(config, notification, retryAt)
    return true
  }

  const workers = configs.flatMap((config) => {
    const report = options.report
    return [
      poll(config, 'feed', () => takeDeliveries(config)),
      runAssessments(config),
      ...(report ? [poll(config, 'notification', () => sendNotification(config, report))] : [])
    ]
  })
  return async () => {
    stop.abort()
    await Promise.all(workers)
    await Promise.all(assessments)
  }
}
