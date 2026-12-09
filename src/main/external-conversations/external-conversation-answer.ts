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
  promptId: string,
  rawAnswer: string | ConnectorAnswer | RichPromptAnswer,
  signal: AbortSignal
): Promise<Delivery> {
  const answer =
    typeof rawAnswer === 'string'
      ? { optionId: rawAnswer }
      : 'kind' in rawAnswer
        ? { rich: rawAnswer }
        : rawAnswer
  if (signal.aborted) {
    return refused('connectors_disabled')
  }
  const found = 'rich' in answer ? findLink(seam.store, key) : requireLink(seam.store, key)
  if (!found) {
    return refused('prompt_not_pending')
  }
  const { link } = found
  // An answer is a delivery too, so a bot's is checked against the bot (paused, gone, bots off).
  const botRefusal = link.bot && (host.bots ? host.bots.refusal(link.bot.botId) : 'bot_not_found')
  if (botRefusal) {
    return refused(botRefusal)
  }
  // The connector knows of its own answer, so it is never told as answered in Orca. Taken first:
  // the agent may work on before the answer settles.
  const keep = seam.events?.answering(link.paneKey, promptId)
  // Kept unless it surely landed: an unproven one at worst reads answered in Orca, as before.
  let outcome: Delivery | null = null
  try {
    const chat = currentChat(host.chat)
    outcome =
      'rich' in answer
        ? await answerRichChatPrompt(chat, link, promptId, answer.rich, signal)
        : await answerChatPrompt(chat, link, { promptId, signal, ...answer })
    return outcome
  } finally {
    if (outcome?.outcome !== 'accepted') {
      keep?.()
    }
  }
}
