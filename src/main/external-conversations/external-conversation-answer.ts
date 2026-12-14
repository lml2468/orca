import type { ConnectorAnswer } from '../../shared/connectors/connector-cloud-contract'
import { currentChat } from './external-conversation-chat'
import { answerChatPrompt } from './external-conversation-chat-prompts'
import type { ConversationEvents } from './external-conversation-events'
import type { ExternalConversationHost } from './external-conversation-host'
import { findLink, requireLink } from './external-conversation-links'
import { answerRichChatPrompt, type RichPromptAnswer } from './external-conversation-rich-prompts'
import type { ExternalConversationSeamDeps } from './external-conversation-seam'
import { refused, type ConversationKey, type Delivery } from './external-conversation-types'

export type AnswerSeam = Pick<ExternalConversationSeamDeps, 'store'> & {
  events: ConversationEvents | null
}

/** A connector's answer to the prompt its conversation's agent shows. */
export async function answerConversation(
  host: ExternalConversationHost,
  seam: AnswerSeam,
  key: ConversationKey,
  answer: { promptId: string; signal: AbortSignal } & (ConnectorAnswer | RichPromptAnswer)
): Promise<Delivery> {
  const { promptId, signal } = answer
  if (signal.aborted) {
    return refused('connectors_disabled')
  }
  const found = 'kind' in answer ? findLink(seam.store, key) : requireLink(seam.store, key)
  if (!found) {
    return refused('prompt_not_pending')
  }
  const { link } = found
  // An answer is a delivery too, so a bot's is checked against the bot (paused, gone, bots off).
  const botRefusal = link.bot && (host.bots ? host.bots.refusal(link.bot.botId) : 'bot_not_found')
  if (botRefusal) {
    return refused(botRefusal)
  }
  // Suppress the connector's own echo by journal id before the agent sees the answer.
  let keep: (() => void) | undefined
  let outcome: Delivery | null = null
  try {
    const chat = currentChat(host.chat)
    if ('kind' in answer) {
      keep = seam.events?.answering(link.paneKey, promptId)
      outcome = await answerRichChatPrompt(chat, link, promptId, answer, signal)
    } else {
      outcome = await answerChatPrompt(chat, link, answer, (itemId) => {
        keep = seam.events?.answering(link.paneKey, itemId)
      })
    }
    return outcome
  } finally {
    if (outcome?.outcome !== 'accepted') {
      keep?.()
    }
  }
}
