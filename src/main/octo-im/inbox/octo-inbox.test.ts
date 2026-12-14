import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import Database from '../../sqlite/sync-database'
import { octoEligible } from '../protocol/octo-connection'
import {
  fromOctoEvent,
  normalizeOctoMessage,
  octoDeliveryId,
  parseOctoJson
} from '../protocol/octo-messages'
import { OctoInboxStore, type OctoBinding } from './octo-inbox-store'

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

it('retains a scoped quote across a database reopen and a replay without redelivering', () => {
  const inboxPath = join(mkdtempSync(join(tmpdir(), 'orca-octo-inbox-')), 'inbox.sqlite')
  const previous = new Database(inboxPath)
  previous.exec(`
    CREATE TABLE octo_inbox (
      binding TEXT NOT NULL, delivery_id TEXT NOT NULL, seq INTEGER NOT NULL,
      timestamp INTEGER NOT NULL, body TEXT, state TEXT NOT NULL, source_message_id TEXT,
      PRIMARY KEY(binding, delivery_id)
    ) WITHOUT ROWID;
    CREATE TABLE octo_reply_attempts (
      binding TEXT NOT NULL, effect TEXT NOT NULL, state TEXT NOT NULL, receipt TEXT,
      PRIMARY KEY(binding, effect)
    ) WITHOUT ROWID;
  `)
  const ws = normalizeOctoMessage(
    {
      messageId: '9007199254740993',
      messageSeq: 42,
      fromUid: 'alice',
      channelId: 'alice',
      channelType: 1,
      timestamp: 1806200001,
      payload: {
        type: 1,
        content: '你好呀',
        reply: { from_uid: 'bob', payload: { type: 1, content: 'An earlier message' } }
      }
    },
    binding.robotId
  )!
  const http = fromOctoEvent(
    parseOctoJson(
      '{"message_id":9007199254740993,"message_seq":42,"from_uid":"alice","timestamp":1806200001,"payload":{"type":1,"content":"你好呀"}}'
    ),
    binding.robotId
  )!
  const deliveryId = octoDeliveryId(binding.id, ws)
  previous
    .prepare("INSERT INTO octo_inbox VALUES (?, 'legacy', 41, ?, NULL, 'accepted', ?)")
    .run(binding.id, ws.timestamp, '9007199254740992')
  previous.close()

  const inbox = new OctoInboxStore(inboxPath)
  inbox.take(binding, ws, true)
  expect(inbox.next(binding.id)).toMatchObject({
    deliveryId,
    message: { id: '9007199254740993', channelType: 1, channelId: 'alice' }
  })
  inbox.settle(binding.id, deliveryId, 'accepted')

  expect(
    inbox.beginReply(binding.id, deliveryId, { channelId: 'alice', messageId: '9007199254740993' })
  ).toBe('send')
  inbox.dispose()

  const reopened = new OctoInboxStore(inboxPath)
  reopened.take(binding, http, true)
  expect(reopened.next(binding.id)).toBeNull()
  expect(reopened.replySource(binding, deliveryId, 1, 'alice').quote).toEqual({
    message_id: '9007199254740993',
    message_seq: 42,
    from_uid: 'alice',
    payload: { type: 1, content: '你好呀' }
  })
  expect(reopened.replySource(binding, deliveryId, 5, 'group____thread').quote).toBeUndefined()
  expect(reopened.replySource(binding, 'legacy', 1, 'alice')).toEqual({
    messageId: '9007199254740992',
    quote: undefined
  })
  expect(reopened.beginReply(binding.id, deliveryId)).toBe('uncertain')
  expect(reopened.uncertain(binding.id)).toEqual({
    uncertainReplies: 1,
    uncertainReplyLocations: [{ channelId: 'alice', messageId: '9007199254740993' }]
  })
  reopened.recordReply(binding.id, deliveryId, 'sent', '9007199254740994')
  expect(reopened.beginReply(binding.id, deliveryId)).toBe('sent')
  expect(reopened.replySource(binding, deliveryId, 1, 'alice').quote).toBeUndefined()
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

it('defers the whole failing channel without reordering it or blocking another channel', () => {
  const inbox = new OctoInboxStore(':memory:')
  const first = {
    id: '11',
    seq: 1,
    timestamp: 1806200001,
    from: 'alice',
    text: 'one',
    mentioned: true,
    channelType: 2 as const,
    channelId: 'a'
  }
  inbox.take(binding, first, true)
  inbox.take(binding, { ...first, seq: 2, id: '12', text: 'two' }, true)
  inbox.take(binding, { ...first, seq: 3, id: '13', channelId: 'b' }, true)
  const head = inbox.next(binding.id)!
  inbox.settle(binding.id, head.deliveryId, 'submitting')
  const blocked = [JSON.stringify([binding.id, 2, 'a'])]
  expect(inbox.next(binding.id, blocked)?.message.id).toBe('13')
  expect(inbox.next(binding.id)?.message.id).toBe('11')
  inbox.settle(binding.id, head.deliveryId, 'accepted')
  expect(inbox.next(binding.id)?.message.id).toBe('12')
  inbox.dispose()
})
