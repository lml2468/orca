import { mkdtemp, rm } from 'node:fs/promises'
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
    feed.bindProject({ ...project, consumerToken: 'rotated consumer fixture' })
    expect(feed.authorize(hookId, 'consumer fixture')).toBeNull()
    expect(feed.authorize(hookId, 'rotated consumer fixture')?.projectId).toBe(42)
    expect(feed.deliveries(hookId, 1)).toEqual([])
  } finally {
    feed.close()
    await rm(directory, { recursive: true, force: true })
  }
})
