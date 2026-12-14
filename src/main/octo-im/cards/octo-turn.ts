import type { OctoCardAction } from '../protocol/octo-card-wire'
import type { OctoConnection } from '../protocol/octo-connection'
import { octoConversation } from '../protocol/octo-messages'
import type { OctoPromptCardMeta } from './octo-prompt-card-decoder'
import { chatPaneKey, currentChat } from '../../external-conversations/external-conversation-chat'
import type { ExternalConversationHost } from '../../external-conversations/external-conversation-host'
import { promptRaisedBy } from '../../external-conversations/external-conversation-prompt-audience'
import type { ExternalConversationSeam } from '../../external-conversations/external-conversation-seam'

export function octoTurn(
  seam: ExternalConversationSeam,
  host: ExternalConversationHost,
  externalId: string,
  botId: string
) {
  const key = { source: 'octo' as const, externalId }
  const linked = seam.linkedChat(key, botId)
  if (!linked) {
    return null
  }
  const { sessionId } = linked
  const work = currentChat(host.chat)?.publishedWork(sessionId)
  const opener = work?.activeTurnOpener
  if (promptRaisedBy({ ...key, bot: { kind: 'bot', botId } }, opener ?? null) !== 'conversation') {
    return null
  }
  const paneKey = chatPaneKey(sessionId)
  const turnItemId = work?.activeTurn?.item.itemId ?? opener?.itemId
  return { sessionId, paneKey, turnItemId, turnId: seam.replyTarget(paneKey)?.turnId ?? undefined }
}

export function canActOnPrompt(
  seam: ExternalConversationSeam,
  host: ExternalConversationHost,
  connection: OctoConnection,
  action: OctoCardAction,
  meta: OctoPromptCardMeta
): boolean {
  const { binding } = connection
  const key = octoConversation(binding.id, action)
  const turn = octoTurn(seam, host, key.externalId, binding.botId)
  return (
    connection.canDispatch &&
    turn !== null &&
    (meta.sessionId === undefined || meta.sessionId === turn.sessionId) &&
    (meta.turnId === undefined || meta.turnId === turn.turnId) &&
    (meta.turnItemId === undefined || meta.turnItemId === turn.turnItemId) &&
    (action.operatorUid === binding.ownerUid ||
      seam.turnAskerIds(host, key).includes(action.operatorUid))
  )
}

export function matchesReasoningCard(raw: string, turnId: number, sessionId: string): boolean {
  try {
    const meta: unknown = JSON.parse(raw)
    return (
      typeof meta === 'object' &&
      meta !== null &&
      'turnId' in meta &&
      meta.turnId === turnId &&
      'paneKey' in meta &&
      meta.paneKey === chatPaneKey(sessionId)
    )
  } catch {
    return false
  }
}
