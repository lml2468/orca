import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { GitLabTriageBotStore } from './gitlab-triage-bot-store'

it('commits the cursor with the result and rejects stale completions from another consumer', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gitlab-bot-store-'))
  const assignment = { botId: 'bot', hookId: 'feed' }
  const event = { kind: 'issue', issueIid: 1, action: 'open' } as const
  const worker = new GitLabTriageBotStore(root)
  const otherWorker = new GitLabTriageBotStore(root)
  try {
    expect(
      worker.complete(
        assignment,
        0,
        { deliveryId: 'newer', sequence: 2, event },
        {
          snapshot: 'newest',
          decision: { status: 'manual_review', reason: 'newer evidence' }
        }
      )
    ).toBe(true)
    expect(
      otherWorker.complete(
        assignment,
        0,
        { deliveryId: 'older', sequence: 1, event },
        {
          snapshot: 'stale',
          decision: { status: 'manual_review', reason: 'older evidence' }
        }
      )
    ).toBe(false)
    expect(otherWorker.cursor(assignment)).toBe(2)
    expect(otherWorker.snapshot(assignment, 1)).toBe('newest')
    expect(otherWorker.results(assignment)).toMatchObject([{ deliveryId: 'newer', botId: 'bot' }])
  } finally {
    worker.close()
    otherWorker.close()
    await rm(root, { recursive: true, force: true })
  }
})
