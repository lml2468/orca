import { setTimeout as wait } from 'node:timers/promises'
import { ConnectorReadError } from './gitlab-triage-feed-client'
import type { GitLabTriageBotConfig } from './gitlab-triage-bot-config'
import type { GitLabBotWork } from './gitlab-triage-bot-store'
import type { GitLabTriageBotRemote } from './gitlab-triage-bot-store-ops'

const MAX_CONCURRENT_ASSESSMENTS = 6

export async function runGitLabAssessments(
  store: Pick<GitLabTriageBotRemote, 'nextDelivery'>,
  configs: readonly GitLabTriageBotConfig[],
  options: {
    signal: AbortSignal
    active(config: GitLabTriageBotConfig): boolean
    assessDelivery(config: GitLabTriageBotConfig, delivery: GitLabBotWork): Promise<void>
  }
) {
  const { signal, active, assessDelivery } = options
  const streams = configs.map((config) => ({ config, issueIids: new Set<number>(), retryAt: 0 }))
  const pending = new Set<Promise<void>>()
  let next = 0

  async function dispatch() {
    if (pending.size >= MAX_CONCURRENT_ASSESSMENTS) {
      return false
    }
    for (let checked = 0; checked < streams.length && !signal.aborted; checked++) {
      const stream = streams[next]!
      next = (next + 1) % streams.length
      const { config, issueIids } = stream
      if (Date.now() < stream.retryAt || !active(config)) {
        continue
      }
      const delay = (error: unknown) => {
        if (signal.aborted || Date.now() < stream.retryAt) {
          return
        }
        stream.retryAt = Date.now() + 3_000
        console.warn('[gitlab-triage-bot] assessment worker will retry', {
          projectId: config.projectId,
          status: error instanceof ConnectorReadError ? error.status : undefined
        })
      }
      try {
        const delivery = await store.nextDelivery(config, Date.now(), [...issueIids])
        if (!delivery || signal.aborted || !active(config)) {
          continue
        }
        const { issueIid } = delivery.event
        issueIids.add(issueIid)
        const running = assessDelivery(config, delivery)
          .catch(delay)
          .finally(() => {
            pending.delete(running)
            issueIids.delete(issueIid)
          })
        pending.add(running)
        return true
      } catch (error) {
        delay(error)
      }
    }
    return false
  }

  while (!signal.aborted) {
    if (!(await dispatch())) {
      const wake = new AbortController()
      try {
        await Promise.race([
          ...pending,
          wait(3_000, undefined, {
            signal: AbortSignal.any([signal, wake.signal]),
            ref: false
          }).catch(() => undefined)
        ])
      } finally {
        wake.abort()
      }
    }
  }
  await Promise.all(pending)
}
