import { createHash } from 'node:crypto'
import { OctoHttpError, type OctoReply } from './octo-api'
import type { OctoConnection } from './octo-connection'
import type { OctoInbox } from './octo-inbox-ops'

export type OctoReplyAddress = { type: number; id: string; replyTo?: string }
export type OctoEffectResult = 'sent' | 'refused' | 'uncertain'

export function octoReplyEffect(deliveryId: string, part: string): string {
  return createHash('sha256')
    .update(JSON.stringify([deliveryId, part]))
    .digest('hex')
}

export async function postOctoEffect(
  connection: OctoConnection,
  inbox: OctoInbox,
  address: OctoReplyAddress,
  effect: string,
  prepare: () => OctoReply | Promise<OctoReply | null>,
  publish: () => void
): Promise<OctoEffectResult> {
  const { binding, api, signal } = connection
  const attempt = await inbox.beginReply(binding.id, effect, {
    channelId: address.id,
    ...(address.replyTo ? { messageId: address.replyTo } : {})
  })
  if (attempt !== 'send') {
    return attempt
  }
  if (!connection.canDispatch) {
    await inbox.recordReply(binding.id, effect, 'retry')
    return 'uncertain'
  }
  const payload = await prepare()
  if (!connection.canDispatch) {
    await inbox.recordReply(binding.id, effect, 'retry')
    return 'uncertain'
  }
  if (!payload) {
    await inbox.recordReply(binding.id, effect, 'refused')
    return 'refused'
  }
  try {
    const receipt = await api.reply(
      address.type,
      address.id,
      payload,
      effect,
      signal,
      address.replyTo
    )
    await inbox.recordReply(binding.id, effect, 'sent', receipt)
    return 'sent'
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
      return 'refused'
    }
    publish()
    return 'uncertain'
  }
}
