// Drains terminal Outbox reply rows into Octo prose/artifacts or octo/v2 retry diagnostic cards.
import type { JournalConnectorReplyRow } from '../../../shared/agent-session/journal/journal-connector-reply'
import { folderWorkspaceKey } from '../../../shared/workspace/identity/workspace-scope'
import { findConversationChat } from '../../external-conversations/external-conversation-links'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import {
  buildOctoRetryErrorCard,
  buildSettledOctoRetryErrorCard,
  parseOctoRetryCardMeta,
  type OctoRetryCardMeta
} from '../cards/octo-retry-cards'
import type { OctoInbox } from '../inbox/octo-inbox-ops'
import type { OctoConnection } from '../protocol/octo-connection'
import { octoParentGroup, parseOctoAddress } from '../protocol/octo-messages'
import { octoReplyArtifacts, readOctoArtifact } from './octo-artifacts'
import { formatOctoOutboxReplyCopy, isRetryableOctoTurnOutcome } from './octo-reply-copy'
import {
  octoReplyEffect,
  postOctoEffect,
  postOctoEffectWithReceipt,
  type OctoReplyAddress
} from './octo-reply-effects'

const RETRY_CARD_TTL_SEC = 24 * 60 * 60

export async function retireStaleOctoRetryCards(
  connection: OctoConnection,
  inbox: OctoInbox,
  externalId: string
): Promise<void> {
  const stale = await inbox.listCardBindingsForConversation(
    connection.binding.id,
    externalId,
    'retry'
  )
  for (const entry of stale) {
    const meta = parseOctoRetryCardMeta(entry.metaJson)
    if (meta) {
      try {
        await connection.api.editInteractiveCard(
          entry.channelType,
          entry.channelId,
          entry.cardMessageId,
          buildSettledOctoRetryErrorCard(meta.errorText, '该会话已有后续进展'),
          entry.cardSeq + 1,
          connection.signal
        )
      } catch {
        // Ignore transient cleanup failures while removing retired bindings.
      }
    }
    await inbox.deleteCardBinding(connection.binding.id, entry.cardMessageId)
  }
}

export async function sendOctoOutboxReply(
  deps: {
    runtime: OrcaRuntimeService
    inbox: OctoInbox
    publish: () => void
  },
  connection: OctoConnection,
  row: JournalConnectorReplyRow
): Promise<boolean> {
  const { runtime, inbox, publish } = deps
  const { binding, api, signal } = connection
  const [bindingId, channelType, channelId] = parseOctoAddress(row.conversation.externalId)
  if (bindingId !== binding.id || !row.fill) {
    return false
  }
  const result = row.fill
  const group = octoParentGroup({ channelType, channelId })
  const isOwnerDm = group === null
  if (['quiet', 'unattributed', 'stop_covered'].includes(result.outcome)) {
    return true
  }
  const effect = result.answerDeliveryId
  if (group === null) {
    if (channelId !== binding.ownerUid || !(await api.human(channelId, binding.spaceId, signal))) {
      return true
    }
  } else if (!group || !(await api.group(group, binding.spaceId, signal))) {
    return true
  }
  const source = await inbox.replySource(binding, effect, channelType, channelId)
  const address = { type: channelType, id: channelId, sourceMessageId: source.messageId }

  const retryable = isRetryableOctoTurnOutcome(result.outcome, result.failure)
  const capabilities = retryable ? await api.cardCapabilities(signal).catch(() => null) : null
  // Fall back to an octo/v2 diagnostic retry card whenever ai.reasoning-process omits reasoning_retry (e.g. @0.4.1).
  const shouldOfferRetryCard = Boolean(
    retryable && capabilities?.interactionEnabled && !capabilities.reasoningTemplate?.hasRetryAction
  )

  if (shouldOfferRetryCard && capabilities) {
    const cardText = formatOctoOutboxReplyCopy(result, { isOwnerDm, hasRetryButton: true })
    const retryCard = cardText
      ? buildOctoRetryErrorCard(cardText, capabilities.maxPayloadBytes)
      : null
    if (cardText && retryCard) {
      await retireStaleOctoRetryCards(connection, inbox, row.conversation.externalId)
      const sent = await postOctoEffectWithReceipt(
        connection,
        inbox,
        address,
        effect,
        () => ({
          type: 17,
          profile: 'octo/v2',
          card_version: '1.5',
          card: retryCard,
          card_seq: 1
        }),
        publish
      )
      if (sent.result === 'sent' && sent.messageId) {
        const askerUid = source.askerUid ?? source.quote?.from_uid ?? binding.ownerUid
        const allowedUids =
          channelType === 1 ? [binding.ownerUid] : [...new Set([askerUid, binding.ownerUid])]
        const meta: OctoRetryCardMeta = {
          kind: 'retry',
          sessionId: row.sessionId,
          errorText: cardText,
          askerUid
        }
        await inbox.saveCardBinding({
          binding: binding.id,
          cardMessageId: sent.messageId,
          externalId: row.conversation.externalId,
          channelType,
          channelId,
          kind: 'retry',
          targetId: row.deliveryId,
          allowedUids,
          metaJson: JSON.stringify(meta),
          cardSeq: 1,
          expiresAt: Math.floor(Date.now() / 1000) + RETRY_CARD_TTL_SEC
        })
      }
      return sent.result !== 'uncertain'
    }
  }

  const text = formatOctoOutboxReplyCopy(result, {
    isOwnerDm,
    hasRetryButton: Boolean(retryable && capabilities?.reasoningTemplate?.hasRetryAction)
  })
  if (!text) {
    return true
  }
  if (result.outcome === 'answered') {
    await retireStaleOctoRetryCards(connection, inbox, row.conversation.externalId)
  }
  const { prose, files } =
    result.outcome === 'answered' ? octoReplyArtifacts(text, effect) : { prose: text, files: [] }
  const sent = await postOctoEffect(
    connection,
    inbox,
    address,
    effect,
    () => api.textReply(prose, signal, source.quote),
    publish
  )
  if (sent !== 'sent' || !files.length) {
    return sent !== 'uncertain'
  }
  return sendOctoReplyArtifacts({ runtime, inbox, publish }, connection, row, address, files)
}

async function sendOctoReplyArtifacts(
  deps: { runtime: OrcaRuntimeService; inbox: OctoInbox; publish: () => void },
  connection: OctoConnection,
  row: JournalConnectorReplyRow,
  address: OctoReplyAddress,
  files: readonly string[]
): Promise<boolean> {
  const { runtime, inbox, publish } = deps
  const { binding, api, signal } = connection
  const effect = row.fill!.answerDeliveryId
  const linked = findConversationChat(
    runtime.requireStore(),
    { source: 'octo', externalId: row.conversation.externalId },
    binding.botId
  )
  const workspace =
    linked?.sessionId === row.sessionId
      ? runtime
          .listFolderWorkspaces()
          .find((folder) => folderWorkspaceKey(folder.id) === linked.worktreeId)
      : undefined
  let refused = false
  let uncertain = false
  for (const name of files) {
    const outcome = await postOctoEffect(
      connection,
      inbox,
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
      publish
    )
    refused ||= outcome === 'refused'
    uncertain ||= outcome === 'uncertain'
  }
  if (refused) {
    const notice = await postOctoEffect(
      connection,
      inbox,
      address,
      octoReplyEffect(effect, 'attachment-failure'),
      () => ({ type: 1, content: '部分结果附件未能发送。可在 Orca 中查看本轮结果。' }),
      publish
    )
    uncertain ||= notice === 'uncertain'
  }
  return !uncertain
}
