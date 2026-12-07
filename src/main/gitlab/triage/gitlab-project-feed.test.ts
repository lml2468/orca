import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { GitLabProjectFeed } from '../../../../cloud/apps/gitlab-connector/src/project-feed'
import { GitLabTriageDatabase } from './gitlab-triage-database'
import { gitLabTriageSecretDigest } from './gitlab-triage-receiver'

it('preserves existing receipts during upgrade and isolates consumer credentials by project', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gitlab-project-feed-'))
  const filename = join(directory, 'inbox.sqlite')
  const project = {
    instanceUrl: 'https://gitlab.example.test',
    projectId: 42,
    botUserId: 8,
    webhookDigest: gitLabTriageSecretDigest('webhook fixture'),
    sealedProjectToken: 'opaque'
  }
  const event = { kind: 'issue', issueIid: 9, action: 'open' } as const
  const legacy = new GitLabTriageDatabase(filename)
  const { hookId } = legacy.bind(project)
  try {
    legacy.enqueue({ ...project, hookId }, 'prior-delivery', event)
  } finally {
    legacy.close()
  }
  const feed = new GitLabProjectFeed(filename)
  try {
    expect(feed.authorize(hookId, 'consumer fixture')).toBeNull()
    expect(feed.bindProject({ ...project, consumerToken: 'consumer fixture' }).hookId).toBe(hookId)
    const second = feed.bindProject({
      ...project,
      projectId: 43,
      webhookDigest: gitLabTriageSecretDigest('second webhook fixture'),
      consumerToken: 'second consumer fixture'
    })
    expect(feed.authorize(second.hookId, 'consumer fixture')).toBeNull()
    expect(feed.authorize(hookId, 'webhook fixture')).toBeNull()
    expect(feed.authorize(hookId, 'consumer fixture')?.projectId).toBe(42)
    expect(feed.deliveries(hookId, 0)).toEqual([
      { sequence: 1, deliveryId: 'prior-delivery', event }
    ])
    const backup = join(directory, 'backup.sqlite')
    await copyFile(filename, backup)
    const streams = [
      { hookId, event, project },
      { hookId: second.hookId, event, project: feed.binding(second.hookId)! }
    ]
    for (let i = 0; i < 30; i++) {
      for (const stream of streams) {
        const binding = { ...stream.project, hookId: stream.hookId }
        expect(feed.enqueue(binding, `${stream.hookId}-${i}`, stream.event)).toBe('stored')
      }
    }
    const firstPage = feed.deliveries(hookId, 0)
    const checkpoint = firstPage.at(-1)!
    expect(firstPage).toHaveLength(25)
    expect(feed.hasCheckpoint(hookId, checkpoint.sequence, String(checkpoint.deliveryId))).toBe(
      true
    )
    expect(
      feed.hasCheckpoint(second.hookId, checkpoint.sequence, String(checkpoint.deliveryId))
    ).toBe(false)
    expect(feed.hasCheckpoint(hookId, checkpoint.sequence, 'incorrect-id')).toBe(false)
    expect(feed.deliveries(hookId, Number(checkpoint.sequence))).toHaveLength(6)
    expect(feed.deliveries(second.hookId, 0)).toHaveLength(25)
    const restored = new GitLabProjectFeed(backup)
    try {
      expect(
        restored.hasCheckpoint(hookId, checkpoint.sequence, String(checkpoint.deliveryId))
      ).toBe(false)
      expect(restored.hasCheckpoint(hookId, 1, 'prior-delivery')).toBe(true)
    } finally {
      restored.close()
    }
    feed.bindProject({ ...project, consumerToken: 'rotated consumer fixture' })
    expect(feed.authorize(hookId, 'consumer fixture')).toBeNull()
    expect(feed.authorize(hookId, 'rotated consumer fixture')?.projectId).toBe(42)
    expect(feed.deliveries(hookId, 1)).toHaveLength(25)
  } finally {
    feed.close()
    await rm(directory, { recursive: true, force: true })
  }
})
