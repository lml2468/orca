import { OctoActionQueue } from './octo-action-queue'
import { NOT_FAILED_REFUSAL } from '../../../shared/connectors/connector-cloud-contract'
import type { ExternalConversationHost } from '../../external-conversations/external-conversation-host'
import type { ExternalConversationSeam } from '../../external-conversations/external-conversation-seam'
import { currentChat } from '../../external-conversations/external-conversation-chat'
import { octoMemberAllowed } from '../protocol/octo-access'
import { octoConversation } from '../protocol/octo-messages'
import { octoTurn, matchesReasoningCard, canActOnPrompt } from './octo-turn'
import type {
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

const OCTO_RESUME_PROMPT = '请继续完成上一轮未完成的请求。'
const accountOf = (bindingId: string) => `octo:${bindingId}`

function isTransientDeliveryFailure(delivery: Delivery): boolean {
  return (
    delivery.outcome === 'unknown' ||
    (delivery.outcome === 'refused' &&
      (delivery.reason === 'agent_not_reachable' || delivery.reason === 'connectors_disabled'))
  )
}

export class OctoCardActionRouter {
  private readonly actions = new OctoActionQueue()

  constructor(
    private readonly host: ExternalConversationHost,
    private readonly getSeam: () => ExternalConversationSeam | null,
    private readonly inbox: OctoInbox
  ) {}

  handle(connection: OctoConnection, action: OctoCardAction): Promise<OctoCardActionOutcome> {
    return this.actions.run(connection, action, () => this.dispatch(connection, action))
  }

  private async dispatch(
    connection: OctoConnection,
    action: OctoCardAction
  ): Promise<OctoCardActionOutcome> {
    const seam = this.getSeam()
    if (!seam || !connection.canDispatch) {
      return 'retry_later'
    }
    const { binding } = connection
    const stored = await this.inbox.getCardBinding(binding.id, action.messageId)
    const key = octoConversation(binding.id, action)
    if (
      !stored ||
      stored.expiresAt <= Math.floor(Date.now() / 1000) ||
      stored.channelType !== action.channelType ||
      stored.channelId !== action.channelId ||
      stored.externalId !== key.externalId ||
      !stored.allowedUids.includes(action.operatorUid) ||
      !(await octoMemberAllowed(connection, action, action.operatorUid))
    ) {
      return 'ignored'
    }
    if (!connection.canDispatch || !currentChat(this.host.chat)) {
      return 'retry_later'
    }
    if (stored.kind === 'prompt') {
      return this.handlePromptAction(connection, seam, stored, action)
    }
    return stored.kind === 'retry'
      ? this.handleRetryAction(connection, seam, stored, action)
      : this.handleReasoningAction(connection, seam, stored, action)
  }

  private async settleInteractiveCard(
    connection: OctoConnection,
    stored: OctoCardBinding,
    card: Record<string, unknown>
  ): Promise<void> {
    await this.inbox.deleteCardBinding(connection.binding.id, stored.cardMessageId)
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
  }

  private async handlePromptAction(
    connection: OctoConnection,
    seam: ExternalConversationSeam,
    stored: OctoCardBinding,
    action: OctoCardAction
  ): Promise<OctoCardActionOutcome> {
    const meta = parseOctoPromptCardMeta(stored.metaJson)
    const key = octoConversation(connection.binding.id, action)
    if (
      !meta ||
      meta.promptId !== stored.targetId ||
      !(await seam.readPrompt(this.host, key, stored.targetId))
    ) {
      return 'ignored'
    }
    if (!connection.canDispatch) {
      return 'retry_later'
    }
    const authorized = () => canActOnPrompt(seam, this.host, connection, action, meta)
    if (!authorized()) {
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
    if (decoded.kind === 'cancel') {
      if (!meta.turnId || !meta.sessionId || !meta.turnItemId) {
        return 'ignored'
      }
      const cancelReceipt = octoReplyEffect(stored.cardMessageId, `cancel:${action.eventId}`)
      const cancelled = await seam.cancel(this.host, key, cancelReceipt, meta.turnId, authorized)
      if (isTransientDeliveryFailure(cancelled)) {
        return 'retry_later'
      }
      await this.settleInteractiveCard(
        connection,
        stored,
        buildSettledOctoPromptCard(
          meta,
          cancelled.outcome === 'accepted' ? '已取消本轮执行' : '该请求已处理或已过期'
        )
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
    seam: ExternalConversationSeam,
    stored: OctoCardBinding,
    action: OctoCardAction
  ): Promise<OctoCardActionOutcome> {
    if (action.actionId !== OCTO_TURN_RETRY_ACTION_ID) {
      return 'ignored'
    }
    const meta = parseOctoRetryCardMeta(stored.metaJson)
    const key = octoConversation(connection.binding.id, action)
    if (
      !meta?.sessionId ||
      seam.linkedChat(key, connection.binding.botId)?.sessionId !== meta.sessionId ||
      (action.operatorUid !== connection.binding.ownerUid && meta.askerUid !== action.operatorUid)
    ) {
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
    seam: ExternalConversationSeam,
    stored: OctoCardBinding,
    action: OctoCardAction
  ): Promise<OctoCardActionOutcome> {
    const key: ConversationKey = { source: 'octo', externalId: stored.externalId }
    const turnId = Number(stored.targetId)
    if (!Number.isSafeInteger(turnId) || turnId <= 0) {
      return 'ignored'
    }
    const linked = seam.linkedChat(key, connection.binding.botId)
    if (!linked || !matchesReasoningCard(stored.metaJson, turnId, linked.sessionId)) {
      return 'ignored'
    }
    if (action.actionId === 'reasoning_stop') {
      const turn = octoTurn(seam, this.host, stored.externalId, connection.binding.botId)
      if (
        turn?.turnId !== turnId ||
        (action.operatorUid !== connection.binding.ownerUid &&
          !seam.turnAskerIds(this.host, key).includes(action.operatorUid))
      ) {
        return 'ignored'
      }
      const cancelReceipt = octoReplyEffect(stored.cardMessageId, `stop:${action.eventId}`)
      const cancelled = await seam.cancel(this.host, key, cancelReceipt, turnId)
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
    seam: ExternalConversationSeam,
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
