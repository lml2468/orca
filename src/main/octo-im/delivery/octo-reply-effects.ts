// Idempotent outbound Octo message sender backed by octo_reply_attempts receipts in SQLite.
import { createHash } from 'node:crypto'
import type { OctoInbox } from '../inbox/octo-inbox-ops'
import { OctoHttpError, type OctoReply } from '../protocol/octo-api'
import type { OctoConnection } from '../protocol/octo-connection'

export type OctoReplyAddress = { type: number; id: string; sourceMessageId?: string }
export type OctoEffectResult = 'sent' | 'refused' | 'uncertain'
export type OctoEffectReceipt = { result: OctoEffectResult; messageId?: string }

export function octoReplyEffect(deliveryId: string, part: string): string {
  return createHash('sha256')
    .update(JSON.stringify([deliveryId, part]))
    .digest('hex')
}

export async function postOctoEffectWithReceipt(
  connection: OctoConnection,
  inbox: OctoInbox,
  address: OctoReplyAddress,
  effect: string,
  prepare: () => OctoReply | Promise<OctoReply | null>,
  publish: () => void
): Promise<OctoEffectReceipt> {
  const { binding, api, signal } = connection
  const attempt = await inbox.beginReply(binding.id, effect, {
    channelId: address.id,
    ...(address.sourceMessageId ? { messageId: address.sourceMessageId } : {})
  })
  if (attempt !== 'send') {
    const messageId = attempt === 'sent' ? await inbox.replyReceipt(binding.id, effect) : undefined
    return { result: attempt, ...(messageId ? { messageId } : {}) }
  }
  if (!connection.canDispatch) {
    await inbox.recordReply(binding.id, effect, 'retry')
    return { result: 'uncertain' }
  }
  let payload
  try {
    payload = await prepare()
  } catch (error) {
    await inbox.recordReply(binding.id, effect, 'retry')
    throw error
  }
  if (!connection.canDispatch) {
    await inbox.recordReply(binding.id, effect, 'retry')
    return { result: 'uncertain' }
  }
  if (!payload) {
    await inbox.recordReply(binding.id, effect, 'refused')
    return { result: 'refused' }
  }
  try {
    const receipt = await api.reply(address.type, address.id, payload, effect, signal)
    await inbox.recordReply(binding.id, effect, 'sent', receipt)
    return { result: 'sent', messageId: receipt }
  } catch (error) {
    if (error instanceof OctoHttpError && [401, 429].includes(error.status)) {
      await inbox.recordReply(binding.id, effect, 'retry')
      throw error
    }
    if (
      error instanceof OctoHttpError &&
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 408
    ) {
      await inbox.recordReply(binding.id, effect, 'refused')
      return { result: 'refused' }
    }
    publish()
    return { result: 'uncertain' }
  }
}

export async function postOctoEffect(
  connection: OctoConnection,
  inbox: OctoInbox,
  address: OctoReplyAddress,
  effect: string,
  prepare: () => OctoReply | Promise<OctoReply | null>,
  publish: () => void
): Promise<OctoEffectResult> {
  const { result } = await postOctoEffectWithReceipt(
    connection,
    inbox,
    address,
    effect,
    prepare,
    publish
  )
  return result
}
