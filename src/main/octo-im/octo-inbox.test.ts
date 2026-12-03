import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import Database from '../sqlite/sync-database'
import { octoEligible } from './octo-connection'
import { OctoInboxStore, type OctoBinding } from './octo-inbox-store'
import { fromOctoEvent, normalizeOctoMessage, octoDeliveryId, parseOctoJson } from './octo-messages'

const binding: OctoBinding = {
  id: 'f0d66b8f-2bbb-4afc-9dfd-aad867d8942b',
  botId: 'orca-bot',
  apiUrl: 'https://octo.example/api',
  robotId: 'octo-bot',
  botName: 'Octo Bot',
  spaceId: 'space',
  ownerUid: 'alice',
  groupUserIds: [],
  paused: false,
  sealed: 'test',
  notBefore: 1806200000
}

it('keeps a single accepted delivery across transport replay and a database reopen', () => {
  const inboxPath = join(mkdtempSync(join(tmpdir(), 'orca-octo-inbox-')), 'inbox.sqlite')
  const previous = new Database(inboxPath)
  previous.exec(`
    CREATE TABLE octo_inbox (
      binding TEXT NOT NULL, delivery_id TEXT NOT NULL, seq INTEGER NOT NULL,
      timestamp INTEGER NOT NULL, body TEXT, state TEXT NOT NULL,
      PRIMARY KEY(binding, delivery_id)
    ) WITHOUT ROWID;
    CREATE TABLE octo_reply_attempts (
      binding TEXT NOT NULL, effect TEXT NOT NULL, state TEXT NOT NULL, receipt TEXT,
      PRIMARY KEY(binding, effect)
    ) WITHOUT ROWID;
  `)
  previous.close()
  const ws = normalizeOctoMessage(
    {
      messageId: '9007199254740993',
      messageSeq: 42,
      fromUid: 'alice',
      channelId: 'alice',
      channelType: 1,
      timestamp: 1806200001,
      payload: { type: 1, content: 'test' }
    },
    binding.robotId
  )!
  const http = fromOctoEvent(
    parseOctoJson(
      '{"message_id":9007199254740993,"message_seq":42,"from_uid":"alice","timestamp":1806200001,"payload":{"type":1,"content":"test"}}'
    ),
    binding.robotId
  )!

  const inbox = new OctoInboxStore(inboxPath)
  inbox.take(binding, ws, true)
  expect(inbox.next(binding.id)).toMatchObject({
    deliveryId: octoDeliveryId(binding.id, ws),
    message: { id: '9007199254740993', channelType: 1, channelId: 'alice' }
  })
  inbox.settle(binding.id, octoDeliveryId(binding.id, ws), 'accepted')

  expect(
    inbox.beginReply(binding.id, 'a-reply', { channelId: 'alice', messageId: '9007199254740993' })
  ).toBe('send')
  inbox.dispose()

  const reopened = new OctoInboxStore(inboxPath)
  reopened.take(binding, http, true)
  expect(reopened.next(binding.id)).toBeNull()
  expect(reopened.sourceMessageId(binding.id, octoDeliveryId(binding.id, ws))).toBe(
    '9007199254740993'
  )
  expect(reopened.beginReply(binding.id, 'a-reply')).toBe('uncertain')
  expect(reopened.uncertain(binding.id)).toEqual({
    uncertainReplies: 1,
    uncertainReplyLocations: [{ channelId: 'alice', messageId: '9007199254740993' }]
  })
  reopened.dispose()
})

it('migrates legacy senders to group mentions while keeping direct messages owner-only', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'orca-octo-permissions-')), 'inbox.sqlite')
  const initial = new OctoInboxStore(path)
  initial.save(binding)
  initial.dispose()
  const db = new Database(path)
  db.prepare('UPDATE octo_bindings SET body=?').run(
    JSON.stringify({ ...binding, groupUserIds: undefined, senders: ['bob'], groups: ['old-group'] })
  )
  db.close()
  const reopened = new OctoInboxStore(path)
  const [restored] = reopened.bindings()
  reopened.dispose()
  expect(restored).toEqual({ ...binding, groupUserIds: ['bob'] })

  const now = 1806200001
  const message = { id: '99', seq: 1, timestamp: now, text: 'test', mentioned: true, from: 'bob' }
  expect(octoEligible(restored, { ...message, channelType: 1, channelId: 'bob' }, now)).toBe(false)
  expect(octoEligible(restored, { ...message, channelType: 2, channelId: 'new-group' }, now)).toBe(
    true
  )
  expect(
    octoEligible(restored, { ...message, channelType: 5, channelId: 'new-group____topic' }, now)
  ).toBe(true)
})
