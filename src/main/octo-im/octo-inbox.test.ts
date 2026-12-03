import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { OctoInboxStore, type OctoBinding } from './octo-inbox-store'
import { fromOctoEvent, normalizeOctoMessage, octoDeliveryId, parseOctoJson } from './octo-messages'

it('keeps a single accepted delivery across transport replay and a database reopen', () => {
  const binding: OctoBinding = {
    id: 'f0d66b8f-2bbb-4afc-9dfd-aad867d8942b',
    botId: 'orca-bot',
    apiUrl: 'https://octo.example/api',
    robotId: 'octo-bot',
    botName: 'Octo Bot',
    spaceId: 'space',
    ownerUid: 'alice',
    senders: [],
    groups: [],
    paused: false,
    sealed: 'test',
    notBefore: 1806200000
  }
  const inboxPath = join(mkdtempSync(join(tmpdir(), 'orca-octo-inbox-')), 'inbox.sqlite')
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

  expect(inbox.beginReply(binding.id, 'a-reply')).toBe('send')
  inbox.dispose()

  const reopened = new OctoInboxStore(inboxPath)
  reopened.take(binding, http, true)
  expect(reopened.next(binding.id)).toBeNull()
  expect(reopened.beginReply(binding.id, 'a-reply')).toBe('uncertain')
  reopened.dispose()
})
