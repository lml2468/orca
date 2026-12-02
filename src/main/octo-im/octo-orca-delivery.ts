import { setTimeout as delay } from 'node:timers/promises'
import type { JournalConnectorReplyRow } from '../../shared/agent-session/journal/journal-connector-reply'
import type { ExternalConversationHost } from '../external-conversations/external-conversation-host'
import type { ConnectorMessage } from '../external-conversations/external-conversation-types'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { OctoHttpError } from './octo-api'
import { octoEligible, type OctoConnection } from './octo-connection'
import type { OctoInbox, OctoInboxEntry } from './octo-inbox-ops'
import { octoConversation, octoParentGroup, parseOctoAddress } from './octo-messages'

const journal = () => getStructuredAgentSessionHost()?.deps.store.connectorReplies()
const accountOf = (id: string) => `octo:${id}`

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
    const bot = this.runtime.bots.list().find((bot) => bot.id === binding.botId)
    if (!seam || !bot || !connection.canDispatch) {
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
        await this.inbox.settle(binding.id, deliveryId, accepted ? 'accepted' : 'unknown')
        return
      }
    }
    const group = octoParentGroup(message)
    if (
      !octoEligible(binding, message) ||
      !(await api.human(message.from, binding.spaceId, signal)) ||
      (group !== null && !(await api.group(group, binding.spaceId, signal)))
    ) {
      await this.inbox.settle(binding.id, deliveryId, 'refused')
      return
    }
    if (!connection.canDispatch) {
      return
    }
    await this.inbox.settle(binding.id, deliveryId, 'submitting')
    const request: ConnectorMessage = {
      text: message.text,
      signal,
      asker: {
        userId: message.from,
        role: binding.ownerUid === message.from ? 'owner' : 'member',
        place: {
          kind: message.channelType === 1 ? 'direct_message' : 'channel',
          id: message.channelId
        },
        text: message.text,
        context: []
      },
      reply: { account: accountOf(binding.id) }
    }
    const result = await seam.start(this.host, key, deliveryId, {
      ...request,
      agent: bot.agent,
      target: { kind: 'bot', botId: binding.botId },
      prompt: message.text
    })
    await this.inbox.settle(binding.id, deliveryId, result.initial.outcome)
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
        if (await this.sendReply(connection, row)) {
          await outbox.sent([{ account, deliveryId: row.deliveryId }])
        }
      }
      if (rows.length < 50) {
        break
      }
      cursor = rows.at(-1)!.deliveryId
    }
  }

  private async sendReply(
    connection: OctoConnection,
    row: JournalConnectorReplyRow
  ): Promise<boolean> {
    const { binding, api, signal } = connection
    const [bindingId, channelType, channelId] = parseOctoAddress(row.conversation.externalId)
    if (bindingId !== binding.id) {
      return false
    }
    const result = row.fill!
    const text =
      result.outcome === 'answered'
        ? result.prose?.trim()
        : ['failed', 'interrupted', 'cancelled', 'no_answer'].includes(result.outcome)
          ? 'This turn did not finish with a reply. Open the conversation in Orca for details.'
          : ''
    if (!text) {
      return true
    }
    const effect = result.answerDeliveryId
    if (channelType === 1) {
      if (channelId !== binding.ownerUid && !binding.senders.includes(channelId)) {
        return true
      }
      if (!(await api.human(channelId, binding.spaceId, signal))) {
        return true
      }
    } else {
      const group = channelType === 5 ? channelId.split('____')[0] : channelId
      if (!binding.groups.includes(group) || !(await api.group(group, binding.spaceId, signal))) {
        return true
      }
    }
    if (!connection.canDispatch) {
      return false
    }
    const attempt = await this.inbox.beginReply(binding.id, effect)
    if (attempt !== 'send') {
      return attempt !== 'uncertain'
    }
    if (!connection.canDispatch) {
      await this.inbox.recordReply(binding.id, effect, 'retry')
      return false
    }
    try {
      const receipt = await api.reply(channelType, channelId, text, effect, signal)
      await this.inbox.recordReply(binding.id, effect, 'sent', receipt)
      return true
    } catch (error) {
      if (error instanceof OctoHttpError && [401, 429].includes(error.status)) {
        await this.inbox.recordReply(binding.id, effect, 'retry')
        throw error
      }
      if (
        error instanceof OctoHttpError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 408
      ) {
        await this.inbox.recordReply(binding.id, effect, 'refused')
        return true
      }
      this.publish()
      return false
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
    } catch {
      if (!connection.canDispatch) {
        return
      }
      await delay(backoff, undefined, { signal: connection.signal }).catch(() => undefined)
      backoff = Math.min(backoff * 2, 60_000)
    }
  }
}
