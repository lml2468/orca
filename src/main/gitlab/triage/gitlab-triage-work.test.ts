import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { GitLabTriageDatabase } from './gitlab-triage-database'
import { gitLabTriagePolicy } from './gitlab-triage-decision'
import { GitLabTriageStore } from './gitlab-triage-store'
import type { GitLabTriageCompletion } from './gitlab-triage-work'

it('does not enqueue writeback in a dry-run database even with a saved auto policy', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orca-gitlab-read-only-'))
  const file = join(directory, 'inbox.sqlite')
  let database = new GitLabTriageDatabase(file)
  try {
    const { hookId } = database.bind({
      instanceUrl: 'https://gitlab.example.test',
      projectId: 42,
      botUserId: 43,
      webhookDigest: '1'.repeat(64),
      sealedProjectToken: 'opaque-fixture',
      policy: gitLabTriagePolicy.parse({ mode: 'auto', autoComments: true })
    })
    database.enqueue(database.binding(hookId)!, 'eligible-delivery', {
      kind: 'issue',
      issueIid: 7,
      action: 'open'
    })
    database.close()
    database = new GitLabTriageDatabase(file, 'dry_run')
    expect(
      database.completeWork(database.nextWork()!, {
        state: 'settled',
        result: {
          snapshot: 'snapshot',
          witness: 'issue-evidence',
          decision: {
            status: 'needs_details',
            assessment: {
              kind: 'bug',
              area: null,
              missingFields: ['steps'],
              evidenceRefs: ['title'],
              duplicates: []
            },
            suggestedLabels: [],
            commentDraft: 'Describe how to reproduce the issue.'
          }
        }
      })
    ).toBe(true)
    expect(database.actions(hookId)).toEqual([])
    expect(database.results(hookId)).toMatchObject([{ issueIid: 7, mode: 'dry_run' }])
  } finally {
    database.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('retains pending work until explicitly enabled and refuses settlements from an older binding', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orca-gitlab-work-'))
  let store = new GitLabTriageStore(directory)
  const fixture = {
    instanceUrl: 'https://gitlab.example.test',
    projectId: 42,
    botUserId: 43,
    webhookDigest: '1'.repeat(64),
    sealedProjectToken: 'opaque-fixture'
  }
  const outcome = {
    state: 'settled',
    result: { snapshot: 'fixture-snapshot', decision: { status: 'skipped', reason: 'closed' } }
  } as const
  const enabled = gitLabTriagePolicy.parse({ dryRunEnabled: true })
  try {
    const { hookId } = store.bind(fixture)
    const binding = store.binding(hookId)!
    expect(
      store.enqueue(binding, 'delivery-1', { kind: 'issue', issueIid: 9, action: 'close' })
    ).toBe('stored')
    expect(store.nextWork()).toBeNull()

    store.bind({ ...fixture, policy: enabled })
    const initiallyApproved = store.nextWork()!
    const retryAt = 1_000
    expect(store.completeWork(initiallyApproved, { state: 'retry', retryAt })).toBe(true)
    store.close()
    store = new GitLabTriageStore(directory)
    const pending = store.nextWork()!
    expect(pending).toMatchObject({ retryAt, attempts: 1, deliveryId: 'delivery-1' })

    store.bind({ ...fixture, sealedProjectToken: 'rotated', policy: gitLabTriagePolicy.parse({}) })
    expect(store.completeWork(pending, outcome)).toBe(false)
    expect(store.nextWork()).toBeNull()
    expect(store.results(hookId)).toEqual([])

    store.bind({ ...fixture, sealedProjectToken: 'rotated', policy: enabled })
    expect(store.completeWork(store.nextWork()!, outcome)).toBe(true)
    expect(store.results(hookId)).toEqual([
      {
        issueIid: 9,
        deliveryId: 'delivery-1',
        evaluatedAt: expect.any(Number),
        mode: 'dry_run',
        decision: { status: 'skipped', reason: 'closed' }
      }
    ])
    expect(store.nextWork()).toBeNull()
  } finally {
    store.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('fences writeback on pause and preserves an unconfirmed comment reservation through restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orca-gitlab-writeback-'))
  let store = new GitLabTriageStore(directory)
  const fixture = {
    instanceUrl: 'https://gitlab.example.test',
    projectId: 42,
    botUserId: 43,
    webhookDigest: '1'.repeat(64),
    sealedProjectToken: 'opaque-fixture',
    policy: gitLabTriagePolicy.parse({ mode: 'auto', autoComments: true })
  }
  const outcome: GitLabTriageCompletion = {
    state: 'settled',
    result: {
      snapshot: 'fixture-snapshot',
      witness: 'issue-evidence',
      decision: {
        status: 'needs_details',
        assessment: {
          kind: 'bug',
          area: null,
          missingFields: [],
          evidenceRefs: [],
          duplicates: []
        },
        suggestedLabels: [],
        commentDraft: 'Describe how to reproduce the issue.'
      }
    }
  }
  try {
    const { hookId } = store.bind(fixture)
    const binding = store.binding(hookId)!
    const enqueue = (delivery: string) => {
      expect(store.enqueue(binding, delivery, { kind: 'issue', issueIid: 7, action: 'open' })).toBe(
        'stored'
      )
      expect(store.completeWork(store.nextWork()!, outcome)).toBe(true)
    }
    enqueue('before-pause')
    const pausedAction = store.nextAction()!
    expect(store.pause(hookId)).toBe(true)
    expect(store.beginAction(pausedAction, 'create_note', 'digest')).toBe(false)
    store.settleAction(pausedAction, { state: 'skipped', reason: 'paused' })
    store.bind(fixture)

    enqueue('after-resume')
    expect(store.beginAction(store.nextAction()!, 'create_note', 'digest')).toBe(true)
    store.close()
    store = new GitLabTriageStore(directory)
    const inFlight = store.nextAction()!
    expect(inFlight).toMatchObject({
      state: 'sent',
      effect: 'create_note',
      noteBotUserId: 43,
      noteId: null
    })
    store.settleAction(inFlight, { state: 'review', reason: 'write_unconfirmed' })

    enqueue('next-delivery')
    expect(store.beginAction(store.nextAction()!, 'create_note', 'replacement')).toBe(false)
    expect(store.nextAction()).toMatchObject({ state: 'queued', noteBotUserId: 43, noteId: null })
  } finally {
    store.close()
    await rm(directory, { recursive: true, force: true })
  }
})
