// Drains inbound Octo inbox messages into ExternalConversationSeam and flushes owed Outbox replies.
import { setTimeout as delay } from 'node:timers/promises'
import { chatIsIdle, currentChat } from '../../external-conversations/external-conversation-chat'
import type { ExternalConversationHost } from '../../external-conversations/external-conversation-host'
import type {
  ConnectorMessage,
  Delivery
} from '../../external-conversations/external-conversation-types'
import { getStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import type { OctoInbox, OctoInboxEntry } from '../inbox/octo-inbox-ops'
import { OctoHttpError } from '../protocol/octo-api'
import { parseOctoStopCommand } from '../protocol/octo-bot-commands'
import { octoEligible, type OctoConnection } from '../protocol/octo-connection'
import {
  octoConversation,
  octoParentGroup,
  octoQuoteSourceSchema,
  type OctoMessage,
  type OctoQuoteSource
} from '../protocol/octo-messages'
import { octoArtifactDirectory } from './octo-artifacts'
import { sendOctoOutboxReply } from './octo-outbox-reply-sender'
import { formatOctoRefusalCopy } from './octo-reply-copy'
import { octoReplyEffect, postOctoEffect } from './octo-reply-effects'

const journal = () => getStructuredAgentSessionHost()?.deps.store.connectorReplies()
const accountOf = (id: string) => `octo:${id}`

function inlineQuoteOf(message: OctoMessage): OctoQuoteSource | undefined {
  const preview = (message.quotePreview ?? message.text).trim().slice(0, 4000)
  return preview
    ? octoQuoteSourceSchema.safeParse({
        message_id: message.id,
        message_seq: message.seq,
        from_uid: message.from,
        payload: { type: 1, content: preview }
      }).data
    : undefined
}

export class OctoOrcaDelivery {
  constructor(
    private readonly runtime: OrcaRuntimeService,
    private readonly host: ExternalConversationHost,
    private readonly inbox: OctoInbox,
    private readonly publish: () => void
  ) {}

  async drain(connection: OctoConnection): Promise<boolean> {
    const { binding } = connection
    if (!getStructuredAgentSessionHost()) {
      return false
    }
    let remaining = 25
    while (remaining > 0 && connection.canDispatch) {
      const entry = await this.inbox.next(binding.id)
      if (!entry) {
        break
      }
      await this.submit(connection, entry)
      remaining--
    }
    if (connection.canDispatch) {
      await this.reply(connection)
    }
    return remaining === 0
  }

  private async submit(connection: OctoConnection, entry: OctoInboxEntry): Promise<void> {
    const seam = this.runtime.getExternalConversationSeam()
    const { binding, api, signal } = connection
    const { message, deliveryId } = entry
    const bot = this.runtime.bots.list().find((item) => item.id === binding.botId)
    if (!seam || !bot || !connection.canDispatch) {
      return
    }
    const group = octoParentGroup(message)
    if (
      !octoEligible(binding, message) ||
      !(await api.human(message.from, binding.spaceId, signal)) ||
      (group !== null &&
        (!(await api.group(group, binding.spaceId, signal)) ||
          !(await api.groupMember(group, message.from, signal))))
    ) {
      await this.inbox.settle(binding.id, deliveryId, 'refused')
      return
    }
    const key = octoConversation(binding.id, message)
    if (entry.state === 'submitting') {
      const recorded = await seam.receipts.recorded(key, deliveryId)
      const accepted =
        recorded?.outcome === 'accepted' ||
        (await journal()?.read())?.some(
          (row) => row.account === accountOf(binding.id) && row.deliveryId === deliveryId
        )
      if (accepted || seam.receipts.known(key, deliveryId)) {
        await this.settleDelivery(
          connection,
          entry,
          accepted
            ? { outcome: 'accepted' }
            : { outcome: 'unknown', reason: 'replayed_after_restart' }
        )
        return
      }
    }
    if (!connection.canDispatch) {
      return
    }
    if (parseOctoStopCommand(message)) {
      const activeAskers = seam.turnAskerIds(this.host, key)
      if (
        group !== null &&
        activeAskers.length > 0 &&
        message.from !== binding.ownerUid &&
        !activeAskers.includes(message.from)
      ) {
        await this.inbox.settle(binding.id, deliveryId, 'refused')
        return
      }
      const linked = seam.linkedChat(key, binding.botId)
      const wasIdle = !linked || chatIsIdle(currentChat(this.host.chat), linked.sessionId)
      await seam.cancel(this.host, key, deliveryId)
      if (wasIdle) {
        const quote = inlineQuoteOf(message)
        await postOctoEffect(
          connection,
          this.inbox,
          { type: message.channelType, id: message.channelId, sourceMessageId: message.id },
          octoReplyEffect(deliveryId, 'stop-idle'),
          () => api.textReply('当前没有正在运行的任务。', signal, quote),
          this.publish
        )
      }
      await this.inbox.settle(binding.id, deliveryId, 'accepted')
      return
    }
    await this.inbox.settle(binding.id, deliveryId, 'submitting')
    const images = message.imageUrls ? await api.images(message.imageUrls, signal) : undefined
    const capabilities = await api.cardCapabilities(signal).catch(() => null)
    const noteLines = [
      ...(message.quotedText ? ['Earlier context is a quote from the Octo request.'] : []),
      ...(images && images.length < (message.imageUrls?.length ?? 0)
        ? ['Some Octo images could not be loaded.']
        : []),
      ...(message.quotedText || message.imageUrls
        ? [
            `If this request calls for a result file, write it under ${octoArtifactDirectory(deliveryId)}/ in this workspace. Include a relative Markdown link to that .txt, .md, .csv or .json file in your final response so Orca can attach it.`
          ]
        : []),
      ...(!capabilities?.interactionEnabled
        ? [
            'This request comes from Octo IM without interactive form cards enabled. Do not call interactive question tools (e.g. ask_question / AskUserQuestion / request_user_input); ask clarifying questions in plain text reply instead.'
          ]
        : [])
    ]
    const request: ConnectorMessage = {
      text: message.text,
      signal,
      ...(images ? { images } : {}),
      asker: {
        userId: message.from,
        role: binding.ownerUid === message.from ? 'owner' : 'member',
        place: {
          kind: message.channelType === 1 ? 'direct_message' : 'channel',
          id: message.channelId
        },
        text: message.text,
        context: message.quotedText
          ? [{ kind: 'earlier', userId: message.quotedBy ?? 'unknown', text: message.quotedText }]
          : []
      },
      ...(noteLines.length > 0 ? { note: noteLines.join('\n') } : {}),
      reply: { account: accountOf(binding.id) }
    }
    const result = await seam.start(this.host, key, deliveryId, {
      ...request,
      agent: bot.agent,
      target: { kind: 'bot', botId: binding.botId },
      prompt: message.text
    })
    await this.settleDelivery(connection, entry, result.initial)
  }

  private async settleDelivery(
    connection: OctoConnection,
    { message, deliveryId }: OctoInboxEntry,
    delivery: Delivery
  ): Promise<void> {
    const { binding, api, signal } = connection
    if (delivery.outcome === 'accepted' && (message.quotedText || message.imageUrls)) {
      await postOctoEffect(
        connection,
        this.inbox,
        { type: message.channelType, id: message.channelId, sourceMessageId: message.id },
        octoReplyEffect(deliveryId, 'accepted'),
        () => ({ type: 1, content: 'Orca 已受理。' }),
        this.publish
      )
      if (!connection.canDispatch) {
        return
      }
    } else if (delivery.outcome === 'refused') {
      const hasOutboxRow = (await journal()?.read())?.some(
        (row) => row.account === accountOf(binding.id) && row.deliveryId === deliveryId
      )
      if (!hasOutboxRow) {
        const isOwnerDm = octoParentGroup(message) === null
        const refusalText = formatOctoRefusalCopy(delivery.reason, delivery.failure, isOwnerDm)
        const quote = inlineQuoteOf(message)
        await postOctoEffect(
          connection,
          this.inbox,
          { type: message.channelType, id: message.channelId, sourceMessageId: message.id },
          octoReplyEffect(deliveryId, 'refused'),
          () => api.textReply(refusalText, signal, quote),
          this.publish
        )
        if (!connection.canDispatch) {
          return
        }
      }
    }
    await this.inbox.settle(binding.id, deliveryId, delivery.outcome)
  }

  private async reply(connection: OctoConnection): Promise<void> {
    const { binding } = connection
    const outbox = journal()
    if (!outbox) {
      return
    }
    const account = accountOf(binding.id)
    let cursor: string | null = null
    while (connection.canDispatch) {
      const rows = await outbox.readOwed(account, cursor, 50)
      for (const row of rows) {
        if (!connection.canDispatch) {
          return
        }
        if (row.conversation.source !== 'octo' || !row.fill) {
          continue
        }
        const ok = await sendOctoOutboxReply(
          { runtime: this.runtime, inbox: this.inbox, publish: this.publish },
          connection,
          row
        )
        if (ok) {
          await outbox.sent([{ account, deliveryId: row.deliveryId }])
        }
      }
      if (rows.length < 50) {
        break
      }
      cursor = rows.at(-1)!.deliveryId
    }
  }
}

export async function drainOctoDelivery(
  delivery: OctoOrcaDelivery,
  connection: OctoConnection
): Promise<void> {
  let backoff = 1000
  while (connection.canDispatch) {
    try {
      if (!(await delivery.drain(connection))) {
        return
      }
      backoff = 1000
    } catch (error) {
      if (!connection.canDispatch) {
        return
      }
      if (error instanceof OctoHttpError && error.status === 401) {
        connection.requireCredentials()
        return
      }
      const retryAfter = error instanceof OctoHttpError ? error.retryAfterMs : 0
      await delay(Math.min(2 ** 31 - 1, Math.max(backoff, retryAfter)), undefined, {
        signal: connection.signal
      }).catch(() => undefined)
      backoff = Math.min(backoff * 2, 60_000)
    }
  }
}
