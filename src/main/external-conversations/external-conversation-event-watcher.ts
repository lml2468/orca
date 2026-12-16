import { sessionProviderOf, watchChatNews, type chatTurnFacts } from './external-conversation-chat'
import { ConversationEvents } from './external-conversation-events'
import type { ChatDeliveries } from './external-conversation-chat-delivery'
import { chatPromptReads } from './external-conversation-prompt-standing'
import { chatPromptFacts } from './external-conversation-chat-prompts'
import { conversationWorkerActivities } from './external-conversation-workers'
import {
  HOST_CLOCK,
  type ExternalConversationHost,
  type ExternalConversationSeamDeps
} from './external-conversation-host'

export function watchConversationEvents(
  deps: ExternalConversationSeamDeps,
  host: ExternalConversationHost,
  deliveries: ChatDeliveries,
  turns: ReturnType<typeof chatTurnFacts>,
  promptsAudience: () => boolean
): ConversationEvents {
  return new ConversationEvents({
    store: deps.store,
    readHookRow: deps.readHookRow,
    onAgentPaneChange: deps.onAgentPaneChange,
    agentOf: (id) => sessionProviderOf(host.chat, id),
    ...chatPromptReads(host.chat),
    onChatNews: (listener) => (host.chat ? watchChatNews(host.chat, listener) : () => {}),
    onWatchDisposed: () => deliveries.followUnwatched(host.chat),
    chatTurnOrigin: (sessionId, turnAt) => deliveries.origin(sessionId, turnAt),
    ...(deps.actsForOf ? { actsForOf: deps.actsForOf } : {}),
    chatTurnDelivered: turns.delivered,
    runningTurnReported: turns.reported,
    chatTurnDelivery: (sessionId, turnAt) => deliveries.started(sessionId, turnAt),
    chatTurnWaiting: (sessionId) => deliveries.waiting(sessionId),
    workLinks: async (link) => (await host.bots?.workLinks(link)) ?? [],
    workerActivities: (links, options) => conversationWorkerActivities(host, links, options),
    promptsAudience,
    mirrorTurn: (sessionId) => deps.slackMirror?.()?.turnEnded(sessionId) ?? null,
    replyFill: () => deps.replyFill?.() ?? null,
    ...chatPromptFacts(host.chat),
    ...HOST_CLOCK
  })
}
