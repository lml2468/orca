import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { BotsDbWorkerClient } from '../../bots/db-worker/bots-db-worker-client'
import { closeBotsDbStores, handleBotsDbRequest } from '../../bots/db-worker/bots-db-worker-entry'
import { inProcessWorker } from '../../worker-threads/in-process-worker.test-fixture'
import { gitLabTriageSecretDigest, startGitLabTriageWebhook } from './gitlab-triage-webhook'

it('admits one durable inbox entry per authenticated project and delivery across restarts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orca-gitlab-inbox-'))
  const secret = 'p0-webhook-32-character-fixture-secret'
  const worker = () => new BotsDbWorkerClient(inProcessWorker(handleBotsDbRequest).factory)
  const setup = worker()
  const store = setup.gitLabTriage(directory)
  const bind = async (projectId: number, webhookSecret: string) =>
    (
      await store.bind({
        instanceUrl: 'https://gitlab.example.test',
        projectId,
        botUserId: 80,
        webhookDigest: gitLabTriageSecretDigest(webhookSecret),
        sealedProjectToken: 'opaque-fixture'
      })
    ).hookId
  const first = await bind(42, secret)
  const secondSecret = 'p0-webhook-second-project-fixture-secret'
  const second = await bind(43, secondSecret)
  setup.dispose()
  closeBotsDbStores()
  let listener: Awaited<ReturnType<typeof startGitLabTriageWebhook>> | undefined
  try {
    listener = await startGitLabTriageWebhook(directory, 0, worker())
    const send = async (
      hookId: string,
      projectId: number,
      options: { key?: string; token?: string; action?: string; issueIid?: number } = {}
    ) =>
      (
        await fetch(`http://127.0.0.1:${listener!.port}/gitlab/triage/hooks/${hookId}`, {
          method: 'POST',
          headers: {
            'X-Gitlab-Token': options.token ?? secret,
            'X-Gitlab-Event': 'Issue Hook',
            'Idempotency-Key': options.key ?? 'delivery-1'
          },
          body: JSON.stringify({
            object_kind: 'issue',
            project: { id: projectId },
            object_attributes: {
              iid: options.issueIid ?? 9,
              action: options.action ?? 'open',
              description: 'This text is not retained'
            }
          })
        })
      ).status
    expect(await send(first, 42)).toBe(503)
    listener.admit()
    expect(await send(first, 42, { token: 'wrong' })).toBe(401)
    expect(await send(first, 43)).toBe(403)
    expect(await send(first, 42, { action: 'update', key: 'label-only' })).toBe(204)
    expect(await send(first, 42)).toBe(200)
    expect(await send(second, 43, { token: secondSecret })).toBe(200)
    await listener.stop()
    listener = undefined
    closeBotsDbStores()

    listener = await startGitLabTriageWebhook(directory, 0, worker())
    listener.admit()
    expect(await Promise.all([send(first, 42), send(first, 42)])).toEqual([200, 200])
    expect(await send(first, 42, { issueIid: 10 })).toBe(409)

    const reader = worker()
    const reopened = reader.gitLabTriage(directory)
    try {
      const expected = [
        {
          deliveryId: 'delivery-1',
          receivedAt: expect.any(Number),
          event: { kind: 'issue', action: 'open', issueIid: 9 }
        }
      ]
      expect(await reopened.inbox(first)).toEqual(expected)
      expect(await reopened.inbox(second)).toEqual(expected)
    } finally {
      reader.dispose()
    }
  } finally {
    await listener?.stop()
    closeBotsDbStores()
    await rm(directory, { recursive: true, force: true })
  }
})
