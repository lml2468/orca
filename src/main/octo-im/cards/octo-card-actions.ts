// Enforces 5-layer card_action authorization, at-least-once transient rollback, and in-place card settlement.
import { BoundedMap } from '../../../shared/collections/bounded-map'
import {
  NOT_FAILED_REFUSAL,
  type ConnectorAnswer
} from '../../../shared/connectors/connector-cloud-contract'
import { runKeyedSerializedOperation } from '../../../shared/concurrency/keyed-serialized-operations'
import type { ExternalConversationHost } from '../../external-conversations/external-conversation-host'
import type { RichPromptAnswer } from '../../external-conversations/external-conversation-rich-prompts'
import type {
  ConnectorMessage,
  ConversationKey,
  Delivery
} from '../../external-conversations/external-conversation-types'
import { octoReplyEffect } from '../delivery/octo-reply-effects'
import type { OctoCardBinding, OctoInbox } from '../inbox/octo-inbox-ops'
import type { OctoCardAction } from '../protocol/octo-card-wire'
import type { OctoCardActionOutcome, OctoConnection } from '../protocol/octo-connection'
import {
  buildIncompleteOctoQuestionCard,
  buildSettledOctoPromptCard,
  decodeOctoPromptCardAction,
  parseOctoPromptCardMeta
} from './octo-prompt-cards'
import {
  OCTO_TURN_RETRY_ACTION_ID,
  buildSettledOctoRetryErrorCard,
  parseOctoRetryCardMeta
} from './octo-retry-cards'

const SEEN_EVENT_TTL_MS = 30 * 60 * 1_000
const OCTO_RESUME_PROMPT = '请继续完成上一轮未完成的请求。'
const accountOf = (bindingId: string) => `octo:${bindingId}`

export type OctoCardActionSeam = {
  answer(
    host: ExternalConversationHost,
    key: ConversationKey,
    promptId: string,
    answer: string | ConnectorAnswer | RichPromptAnswer
  ): Promise<Delivery>
  cancel(
    host: ExternalConversationHost,
    key: ConversationKey,
    id: string,
    turnId?: number
  ): Promise<Delivery>
  send(
    host: ExternalConversationHost,
    key: ConversationKey,
    deliveryId: string,
    message: ConnectorMessage
  ): Promise<Delivery>
}

function isTransientDeliveryFailure(delivery: Delivery): boolean {
  return (
    delivery.outcome === 'unknown' ||
    (delivery.outcome === 'refused' &&
      (delivery.reason === 'agent_not_reachable' || delivery.reason === 'connectors_disabled'))
  )
}

export class OctoCardActionRouter {
  private readonly seenEvents = new BoundedMap<string, number>({ maxEntries: 2048 })
  private readonly cardQueues = new Map<string, Promise<void>>()

  constructor(
    private readonly host: ExternalConversationHost,
    private readonly getSeam: () => OctoCardActionSeam | null,
    private readonly inbox: OctoInbox
  ) {}

  private claimEvent(bindingId: string, eventId: string, now = Date.now()): boolean {
    const key = `${bindingId}:${eventId}`
    const existing = this.seenEvents.get(key)
    if (existing !== undefined && existing > now) {
      return false
    }
    this.seenEvents.set(key, now + SEEN_EVENT_TTL_MS)
    return true
  }

  async handle(connection: OctoConnection, action: OctoCardAction): Promise<OctoCardActionOutcome> {
    const { binding } = connection
    if (action.spaceId !== undefined && action.spaceId !== binding.spaceId) {
      return 'ignored'
    }
    if (!this.claimEvent(binding.id, action.eventId)) {
      return 'settled'
    }
    try {
      const outcome = await runKeyedSerializedOperation(
        this.cardQueues,
        `octo-card:${binding.id}:${action.messageId}`,
        async (): Promise<OctoCardActionOutcome> => {
          const seam = this.getSeam()
          if (!seam || !connection.canDispatch) {
            return 'retry_later'
          }
          const stored = await this.inbox.getCardBinding(binding.id, action.messageId)
          if (
            !stored ||
            stored.expiresAt <= Math.floor(Date.now() / 1000) ||
            stored.channelType !== action.channelType ||
            stored.channelId !== action.channelId ||
            !stored.allowedUids.includes(action.operatorUid)
          ) {
            return 'ignored'
          }
          if (stored.kind === 'prompt') {
            return this.handlePromptAction(connection, seam, stored, action)
          }
          return stored.kind === 'retry'
            ? this.handleRetryAction(connection, seam, stored, action)
            : this.handleReasoningAction(connection, seam, stored, action)
        }
      )
      if (outcome === 'retry_later') {
        this.seenEvents.delete(`${binding.id}:${action.eventId}`)
      }
      return outcome
    } catch (error) {
      this.seenEvents.delete(`${binding.id}:${action.eventId}`)
      throw error
    }
  }

  private async settleInteractiveCard(
    connection: OctoConnection,
    stored: OctoCardBinding,
    card: Record<string, unknown>
  ): Promise<void> {
    await connection.api
      .editInteractiveCard(
        stored.channelType,
        stored.channelId,
        stored.cardMessageId,
        card,
        stored.cardSeq + 1,
        connection.signal
      )
      .catch(() => undefined)
    await this.inbox.deleteCardBinding(connection.binding.id, stored.cardMessageId)
  }

  private async handlePromptAction(
    connection: OctoConnection,
    seam: OctoCardActionSeam,
    stored: OctoCardBinding,
    action: OctoCardAction
  ): Promise<OctoCardActionOutcome> {
    const meta = parseOctoPromptCardMeta(stored.metaJson)
    if (!meta) {
      return 'ignored'
    }
    const decoded = decodeOctoPromptCardAction(meta, action.actionId, action.inputs)
    if (decoded.kind === 'invalid') {
      return 'ignored'
    }
    if (decoded.kind === 'incomplete') {
      if (meta.kind !== 'question') {
        return 'ignored'
      }
      const card = buildIncompleteOctoQuestionCard(meta, action.inputs, decoded.missingQuestions)
      if (card) {
        const nextSeq = stored.cardSeq + 1
        await this.inbox.updateCardBindingSeq(connection.binding.id, stored.cardMessageId, nextSeq)
        await connection.api
          .editInteractiveCard(
            stored.channelType,
            stored.channelId,
            stored.cardMessageId,
            card,
            nextSeq,
            connection.signal
          )
          .catch(() => undefined)
      }
      return 'settled'
    }
    const key: ConversationKey = { source: 'octo', externalId: stored.externalId }
    if (decoded.kind === 'cancel') {
      const cancelReceipt = octoReplyEffect(stored.cardMessageId, `cancel:${action.eventId}`)
      const cancelled = await seam.cancel(this.host, key, cancelReceipt)
      if (isTransientDeliveryFailure(cancelled)) {
        return 'retry_later'
      }
      await this.settleInteractiveCard(
        connection,
        stored,
        buildSettledOctoPromptCard(meta, '已取消本轮执行')
      )
      return 'settled'
    }
    const delivery = await seam.answer(this.host, key, stored.targetId, decoded.answer)
    if (delivery.outcome === 'accepted') {
      await this.settleInteractiveCard(
        connection,
        stored,
        buildSettledOctoPromptCard(meta, decoded.settledSummary)
      )
      return 'settled'
    }
    if (delivery.outcome === 'refused' && delivery.reason === 'prompt_not_pending') {
      await this.settleInteractiveCard(
        connection,
        stored,
        buildSettledOctoPromptCard(meta, '该请求已处理或已过期')
      )
      return 'settled'
    }
    return isTransientDeliveryFailure(delivery) ? 'retry_later' : 'ignored'
  }

  private async handleRetryAction(
    connection: OctoConnection,
    seam: OctoCardActionSeam,
    stored: OctoCardBinding,
    action: OctoCardAction
  ): Promise<OctoCardActionOutcome> {
    if (action.actionId !== OCTO_TURN_RETRY_ACTION_ID) {
      return 'ignored'
    }
    const meta = parseOctoRetryCardMeta(stored.metaJson)
    if (!meta) {
      return 'ignored'
    }
    const delivered = await this.resumeConversation(connection, seam, stored, action)
    if (delivered.outcome === 'accepted') {
      await this.settleInteractiveCard(
        connection,
        stored,
        buildSettledOctoRetryErrorCard(meta.errorText, '↻ 已重新发起执行')
      )
      return 'settled'
    }
    if (delivered.outcome === 'refused' && delivered.reason === NOT_FAILED_REFUSAL) {
      await this.settleInteractiveCard(
        connection,
        stored,
        buildSettledOctoRetryErrorCard(meta.errorText, '该会话已继续或已更新，无需重复重试')
      )
      return 'settled'
    }
    return isTransientDeliveryFailure(delivered) ? 'retry_later' : 'ignored'
  }

  private async handleReasoningAction(
    connection: OctoConnection,
    seam: OctoCardActionSeam,
    stored: OctoCardBinding,
    action: OctoCardAction
  ): Promise<OctoCardActionOutcome> {
    const key: ConversationKey = { source: 'octo', externalId: stored.externalId }
    if (action.actionId === 'reasoning_stop') {
      const turnId = Number(stored.targetId)
      const cancelReceipt = octoReplyEffect(stored.cardMessageId, `stop:${action.eventId}`)
      const cancelled = await seam.cancel(
        this.host,
        key,
        cancelReceipt,
        Number.isSafeInteger(turnId) && turnId > 0 ? turnId : undefined
      )
      return isTransientDeliveryFailure(cancelled) ? 'retry_later' : 'settled'
    }
    if (action.actionId === 'reasoning_retry') {
      const delivered = await this.resumeConversation(connection, seam, stored, action)
      if (isTransientDeliveryFailure(delivered)) {
        return 'retry_later'
      }
      if (
        delivered.outcome === 'accepted' ||
        (delivered.outcome === 'refused' && delivered.reason === NOT_FAILED_REFUSAL)
      ) {
        await this.inbox.deleteCardBinding(connection.binding.id, stored.cardMessageId)
      }
      return 'settled'
    }
    return 'ignored'
  }

  private resumeConversation(
    connection: OctoConnection,
    seam: OctoCardActionSeam,
    stored: OctoCardBinding,
    action: OctoCardAction
  ) {
    const { binding, signal } = connection
    const key: ConversationKey = { source: 'octo', externalId: stored.externalId }
    const retryDeliveryId = octoReplyEffect(stored.cardMessageId, `retry:${action.eventId}`)
    return seam.send(this.host, key, retryDeliveryId, {
      text: OCTO_RESUME_PROMPT,
      resume: true,
      signal,
      asker: {
        userId: action.operatorUid,
        role: action.operatorUid === binding.ownerUid ? 'owner' : 'member',
        place: {
          kind: stored.channelType === 1 ? 'direct_message' : 'channel',
          id: stored.channelId
        },
        text: OCTO_RESUME_PROMPT,
        context: []
      },
      reply: { account: accountOf(binding.id) }
    })
  }
}
