import { setTimeout as delay } from 'node:timers/promises'
import type { JournalConnectorReplyRow } from '../../shared/agent-session/journal/journal-connector-reply'
import type { ExternalConversationHost } from '../external-conversations/external-conversation-host'
import type {
  ConnectorMessage,
  Delivery
} from '../external-conversations/external-conversation-types'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { folderWorkspaceKey } from '../../shared/workspace/identity/workspace-scope'
import { findConversationChat } from '../external-conversations/external-conversation-links'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { OctoHttpError } from './octo-api'
import { octoArtifactDirectory, octoReplyArtifacts, readOctoArtifact } from './octo-artifacts'
import { octoEligible, type OctoConnection } from './octo-connection'
import type { OctoInbox, OctoInboxEntry } from './octo-inbox-ops'
import { octoConversation, octoParentGroup, parseOctoAddress } from './octo-messages'
import { octoReplyEffect, postOctoEffect, type OctoReplyAddress } from './octo-reply-effects'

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
        await this.settleDelivery(connection, entry, accepted ? 'accepted' : 'unknown')
        return
      }
    }
    if (!connection.canDispatch) {
      return
    }
    await this.inbox.settle(binding.id, deliveryId, 'submitting')
    const images = message.imageUrls ? await api.images(message.imageUrls, signal) : undefined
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
      ...(message.quotedText || message.imageUrls
        ? {
            note: [
              ...(message.quotedText ? ['Earlier context is a quote from the Octo request.'] : []),
              ...(images && images.length < (message.imageUrls?.length ?? 0)
                ? ['Some Octo images could not be loaded.']
                : []),
              `If this request calls for a result file, write it under ${octoArtifactDirectory(deliveryId)}/ in this workspace. Include a relative Markdown link to that .txt, .md, .csv or .json file in your final response so Orca can attach it.`
            ].join('\n')
          }
        : {}),
      reply: { account: accountOf(binding.id) }
    }
    const result = await seam.start(this.host, key, deliveryId, {
      ...request,
      agent: bot.agent,
      target: { kind: 'bot', botId: binding.botId },
      prompt: message.text
    })
    await this.settleDelivery(connection, entry, result.initial.outcome)
  }

  private async settleDelivery(
    connection: OctoConnection,
    { message, deliveryId }: OctoInboxEntry,
    outcome: Delivery['outcome']
  ): Promise<void> {
    if (outcome === 'accepted' && (message.quotedText || message.imageUrls)) {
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
    }
    await this.inbox.settle(connection.binding.id, deliveryId, outcome)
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
    const group = octoParentGroup({ channelType, channelId })
    if (group === null) {
      if (channelId !== binding.ownerUid) {
        return true
      }
      if (!(await api.human(channelId, binding.spaceId, signal))) {
        return true
      }
    } else {
      if (!group || !(await api.group(group, binding.spaceId, signal))) {
        return true
      }
    }
    const source = await this.inbox.replySource(binding, effect, channelType, channelId)
    const address = { type: channelType, id: channelId, sourceMessageId: source.messageId }
    const { prose, files } = octoReplyArtifacts(text, effect)
    const sent = await postOctoEffect(
      connection,
      this.inbox,
      address,
      effect,
      () => ({
        type: 1,
        content: prose,
        ...(result.outcome === 'answered' && source.quote ? { reply: source.quote } : {})
      }),
      this.publish
    )
    if (sent !== 'sent' || !files.length) {
      return sent !== 'uncertain'
    }
    return this.sendArtifacts(connection, row, address, files)
  }

  private async sendArtifacts(
    connection: OctoConnection,
    row: JournalConnectorReplyRow,
    address: OctoReplyAddress,
    files: readonly string[]
  ): Promise<boolean> {
    const { binding, api, signal } = connection
    const effect = row.fill!.answerDeliveryId
    const linked = findConversationChat(
      this.runtime.requireStore(),
      { source: 'octo', externalId: row.conversation.externalId },
      binding.botId
    )
    const workspace =
      linked?.sessionId === row.sessionId
        ? this.runtime
            .listFolderWorkspaces()
            .find((folder) => folderWorkspaceKey(folder.id) === linked.worktreeId)
        : undefined
    let refused = false
    let uncertain = false
    for (const name of files) {
      const outcome = await postOctoEffect(
        connection,
        this.inbox,
        address,
        octoReplyEffect(effect, `file:${name}`),
        async () => {
          if (!workspace) {
            return null
          }
          const file = await readOctoArtifact(workspace.folderPath, effect, name).catch(() => null)
          const url = file && (await api.upload(file, signal).catch(() => null))
          return file && url ? { type: 8, url, name, size: file.bytes.length } : null
        },
        this.publish
      )
      refused ||= outcome === 'refused'
      uncertain ||= outcome === 'uncertain'
    }
    if (refused) {
      const notice = await postOctoEffect(
        connection,
        this.inbox,
        address,
        octoReplyEffect(effect, 'attachment-failure'),
        () => ({ type: 1, content: '部分结果附件未能发送。可在 Orca 中查看本轮结果。' }),
        this.publish
      )
      uncertain ||= notice === 'uncertain'
    }
    return !uncertain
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
