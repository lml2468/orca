import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { GitLabTriageBotStore } from './gitlab-triage-bot-store'
import type { GitLabBotDecision } from './gitlab-triage-bot-store'
import { GITLAB_ISSUE_RULE_VERSION } from './gitlab-issue-rules'

it('persists accepted work across restart and prevents retried older events from replacing a newer result', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gitlab-bot-store-'))
  const assignment = { botId: 'bot', hookId: 'feed' }
  const event = { kind: 'issue', issueIid: 1, action: 'open' } as const
  let worker = new GitLabTriageBotStore(root)
  const otherWorker = new GitLabTriageBotStore(root)
  try {
    const delivery = (sequence: number, issueIid: number) => ({
      sequence,
      deliveryId: `delivery-${sequence}`,
      event: { ...event, issueIid }
    })
    expect(() => worker.accept(assignment, 0, [delivery(2, 1), delivery(1, 1)])).toThrow()
    expect(worker.nextDelivery(assignment, 0)).toBeNull()
    expect(worker.cursor(assignment)).toBe(0)
    worker.markFeedCheckpoint(assignment, 0, 'consumer_unauthorized')
    expect(worker.deliveryStatus(assignment).feedError).toBe('consumer_unauthorized')
    worker.markFeedCheckpoint(assignment, 0, null)
    const batch = [delivery(1, 1), delivery(2, 1), delivery(3, 2)]
    expect(worker.accept(assignment, 0, batch)).toBe(true)
    expect(otherWorker.accept(assignment, 0, batch)).toBe(false)
    expect(worker.checkpoint(assignment)).toEqual({
      sequence: 3,
      deliveryId: 'delivery-3',
      feedError: null
    })
    worker.markFeedCheckpoint(assignment, 2, 'checkpoint_mismatch')
    expect(worker.deliveryStatus(assignment).feedError).toBeNull()
    worker.markFeedCheckpoint(assignment, 3, 'checkpoint_mismatch')
    expect(worker.deliveryStatus(assignment).feedError).toBe('checkpoint_mismatch')
    worker.markFeedCheckpoint(assignment, 3, null)
    worker.close()
    worker = new GitLabTriageBotStore(root)
    expect(worker.deliveryStatus(assignment)).toMatchObject({ cursor: 3, pending: 3 })
    const first = worker.nextDelivery(assignment, 0)!
    expect(first.sequence).toBe(1)
    expect(worker.nextDelivery(assignment, 0, [1])?.sequence).toBe(3)
    worker.failDelivery(assignment, first, { reason: 'connector_http_503', retryAt: 20 })
    const unrelated = worker.nextDelivery(assignment, 10)!
    expect(unrelated.sequence).toBe(3)
    expect(worker.complete(assignment, unrelated, null, null)).toBe(true)
    const failed = worker.nextDelivery(assignment, 20)!
    worker.failDelivery(assignment, failed, { reason: 'connector_http_503', retryAt: null })
    expect(worker.deliveryStatus(assignment).failed).toMatchObject([{ sequence: 1, attempts: 2 }])
    const newer = worker.nextDelivery(assignment, 20)!
    expect(newer.sequence).toBe(2)
    const result = {
      snapshot: 'newest',
      decision: { status: 'manual_review', reason: 'newer evidence' }
    } as const
    expect(worker.complete(assignment, newer, result, 'Newer report')).toBe(true)
    expect(otherWorker.complete(assignment, newer, result, 'Duplicate report')).toBe(false)
    expect(worker.retryDelivery(assignment, 1)).toBe(true)
    const retry = worker.nextDelivery(assignment, 20)!
    expect(
      worker.complete(assignment, retry, { ...result, snapshot: 'stale' }, 'Stale report')
    ).toBe(true)
    worker.close()
    worker = new GitLabTriageBotStore(root)
    expect(worker.snapshot(assignment, 1)).toBe('newest')
    expect(worker.results(assignment)).toMatchObject([{ deliveryId: 'delivery-2', botId: 'bot' }])
    const notice = worker.nextNotification(assignment, 0)!
    expect(notice).toMatchObject({ sequence: 2, deliveryId: 'delivery-2', body: 'Newer report' })
    worker.finishNotification(assignment, notice, 10)
    expect(otherWorker.nextNotification(assignment, 0)).toBeNull()
    const retriedNotice = otherWorker.nextNotification(assignment, 10)!
    expect(retriedNotice.attempts).toBe(1)
    otherWorker.finishNotification(assignment, retriedNotice, null)
    expect(worker.deliveryStatus(assignment)).toMatchObject({
      cursor: 3,
      pending: 0,
      notifications: 0,
      failed: []
    })
  } finally {
    worker.close()
    otherWorker.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('requires current evidence to confirm a stage across delivery and restore boundaries', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gitlab-confirmation-'))
  const store = new GitLabTriageBotStore(directory)
  const assignment = { botId: 'bot', hookId: 'feed' }
  const issueIid = 1
  const revision = 'a'.repeat(64)
  const delivery = (sequence: number) => ({
    sequence,
    deliveryId: `receipt-${sequence}`,
    event: { kind: 'issue', issueIid, action: 'update' } as const
  })
  const result = {
    snapshot: 'snapshot',
    witness: 'witness',
    decision: {
      status: 'staged',
      kind: 'question',
      schemaVersion: GITLAB_ISSUE_RULE_VERSION,
      classificationEvidence: { source: 'title', quote: 'Question' },
      fields: {},
      stages: [
        {
          id: 'closure_ready',
          status: 'awaiting_confirmation',
          blockers: [],
          confirmationRevision: revision
        }
      ],
      routeReady: true,
      suggestedLabels: [],
      commentDraft: null,
      duplicates: [],
      coverage: {
        titleTruncated: false,
        descriptionTruncated: false,
        notesOmitted: false,
        truncatedNoteIds: [],
        inaccessibleAttachments: false
      }
    }
  } satisfies GitLabBotDecision
  const confirm = (witness: string) =>
    store.confirmStage(assignment, issueIid, 'closure_ready', revision, 'operator', witness)
  try {
    store.accept(assignment, 0, [delivery(1)])
    store.complete(assignment, store.nextDelivery(assignment, 0)!, structuredClone(result), null)
    expect(confirm('unreviewed')).toBe(false)
    store.markFeedCheckpoint(assignment, 1, 'checkpoint_mismatch')
    expect(confirm('witness')).toBe(false)
    store.markFeedCheckpoint(assignment, 1, null)
    expect(confirm('witness')).toBe(true)
    expect(store.results(assignment)).toMatchObject([
      {
        decision: { stages: [{ status: 'ready', confirmation: { actor: 'operator' } }] }
      }
    ])
    store.accept(assignment, 1, [delivery(2)])
    expect(confirm('witness')).toBe(false)
    expect(store.results(assignment)).toMatchObject([
      { freshness: 'reassessment_required', decision: null }
    ])
    store.complete(
      assignment,
      store.nextDelivery(assignment, 0)!,
      { snapshot: null, decision: { status: 'skipped', reason: 'confidential' } },
      null
    )
    store.accept(assignment, 2, [delivery(3)])
    store.complete(assignment, store.nextDelivery(assignment, 0)!, structuredClone(result), null)
    expect(store.results(assignment)).toMatchObject([
      {
        decision: { stages: [{ status: 'awaiting_confirmation' }] }
      }
    ])
    expect(confirm('witness')).toBe(true)
  } finally {
    store.close()
    await rm(directory, { recursive: true, force: true })
  }
})
