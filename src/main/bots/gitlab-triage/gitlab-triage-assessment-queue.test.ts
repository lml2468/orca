import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { gitLabTriagePolicy } from '../../gitlab/triage/gitlab-triage-decision'
import { runGitLabAssessments } from './gitlab-triage-assessment-queue'
import { GitLabTriageBotStore } from './gitlab-triage-bot-store'

it('fills assessment slots across project streams and preserves Issue order on each stream', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gitlab-assignment-queue-'))
  const store = new GitLabTriageBotStore(root)
  const configs = [1, 2].map((projectId) => ({
    projectId,
    botId: 'bot',
    hookId: `stream-${projectId}`,
    feedUrl: 'https://feed.invalid',
    consumerToken: 'test',
    policy: gitLabTriagePolicy.parse({ mode: 'dry_run' })
  }))
  const stop = new AbortController()
  const firstWave = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<void>()
  const started: string[] = []
  for (const config of configs) {
    store.accept(
      config,
      0,
      [1, 1, 2, 3].map((issueIid, index) => ({
        sequence: index + 1,
        deliveryId: `${config.projectId}:${index + 1}`,
        event: { kind: 'issue', issueIid, action: 'update' }
      }))
    )
  }
  const running = runGitLabAssessments(
    { nextDelivery: async (...args) => store.nextDelivery(...args) },
    configs,
    {
      signal: stop.signal,
      active: () => true,
      async assessDelivery(config, work) {
        started.push(work.deliveryId)
        if (started.length === 6) {
          firstWave.resolve()
        }
        if (started.length <= 6) {
          await finished.promise
        }
        store.complete(config, work, null, null)
        if (started.length === 8) {
          stop.abort()
        }
      }
    }
  )
  try {
    await firstWave.promise
    expect(started).toEqual(['1:1', '2:1', '1:3', '2:3', '1:4', '2:4'])
    finished.resolve()
    await running
    expect(started.slice(6)).toEqual(['1:2', '2:2'])
    expect(configs.map((config) => store.deliveryStatus(config).pending)).toEqual([0, 0])
  } finally {
    stop.abort()
    finished.resolve()
    await running
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})
