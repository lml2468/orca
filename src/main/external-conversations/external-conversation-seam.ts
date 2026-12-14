import type {
  ConnectorAsker,
  ConnectorAnswer
} from '../../shared/connectors/connector-cloud-contract'
import type { AdmittedMessage } from '../native-chat/agent-session-wire/host/structured-agent-session-host-types'
import { isBotAgent } from '../../shared/bot-types'
import { type ConversationChatHost, chatTurnFacts } from './external-conversation-chat'
import { answerConversation } from './external-conversation-answer'
import { botChatFor, reconcileBotChannelPermission } from './external-conversation-bots'
import {
  ChatDeliveries,
  linkedChat,
  type LinkableChat
} from './external-conversation-chat-delivery'
import { cancelConversation } from './external-conversation-cancel'
import { resumeRefusal } from './external-conversation-resume'
import { ConversationChain, type QueuedWork } from './external-conversation-chain'
import { GoneChats } from './external-conversation-gone-chats'
import type { ConversationEvents, ConversationWatchListener } from './external-conversation-events'
import { conversationOwnsTurn } from './external-conversation-chat-turns'
import type { DeliveryReceipts } from './external-conversation-delivery-receipts'
import { watchConversationEvents } from './external-conversation-event-watcher'
import type {
  ExternalConversationHost,
  ExternalConversationSeamDeps
} from './external-conversation-host'
import {
  findLink,
  findLinkForSession,
  findConversationChat,
  type LinkedConversation
} from './external-conversation-links'
import { linkConversationChat } from './external-conversation-link-writes'
import {
  readConversationTurnAskerIds,
  readRichConversationPrompt,
  type RichConversationPrompt,
  type RichPromptAnswer
} from './external-conversation-rich-prompts'
import {
  conversationId,
  type ConnectorMessage,
  type ConnectorStartInput,
  refused,
  type ConversationKey,
  type ConversationStart,
  type Delivery
} from './external-conversation-types'
import { fetchAskerImages } from './connector-asker-images'
import { recordAdmittedTurn, recordLastTurn } from './external-conversation-last-turn'
export type { ExternalConversationSeamDeps } from './external-conversation-host'

/** One enabled period: disabling settles queued work and aborts running work at its next boundary. */
export class ExternalConversationSeam {
  private readonly abort = new AbortController()
  readonly signal = this.abort.signal
  private readonly chain = new ConversationChain(this.abort.signal)
  /** Runs `work` in the conversation's queue after its deliveries; a Stop settles it or aborts it. */
  readonly queued = (key: ConversationKey, work?: QueuedWork): Promise<Delivery> =>
    this.chain.after(conversationId(key), work)
  private readonly linked = new Map<string, { key: ConversationKey; worktreeId: string }>()
  private readonly chatDeliveries = new ChatDeliveries((...link) => this.linkChat(...link))
  /** Built by the first watcher, so an unwatched seam subscribes to nothing. */
  private events: ConversationEvents | null = null
  private readonly releaseRemovals: () => void
  private readonly localWatches = new Set<() => void>()
  /** Links whose chat was deleted: dropped, and the cloud told the thread is free. */
  readonly goneChats: GoneChats

  constructor(private readonly deps: ExternalConversationSeamDeps) {
    this.goneChats = new GoneChats({ ...deps, released: (dropped) => this.unlinked(dropped) })
    // Cancel removed-workspace lanes; surviving links distinguish same-path twins on other hosts.
    this.releaseRemovals = deps.onWorkspaceRemoved((worktreeId) => {
      for (const [id, { key, worktreeId: linkedTo }] of this.linked) {
        if (linkedTo === worktreeId && !findLink(this.deps.store, key)) {
          this.linked.delete(id)
          this.chain.cancel(id, 'agent_not_reachable')
        }
      }
    })
  }

  dispose(reason: 'connectors_disabled'): void {
    this.releaseRemovals()
    this.localWatches.clear()
    this.resetAccount()
    this.chatDeliveries.stopFollowing()
    this.abort.abort(reason)
  }

  /** Signed out or switched account: drop what the last account's cloud was shown; keep working. */
  resetAccount(): void {
    this.events?.reset()
    this.chatDeliveries.clear()
    this.localWatches.forEach((watch) => watch())
  }

  answer(
    host: ExternalConversationHost,
    key: ConversationKey,
    promptId: string,
    answer: string | ConnectorAnswer | RichPromptAnswer
  ): Promise<Delivery> {
    return answerConversation(host, { ...this.deps, events: this.events }, key, {
      ...(typeof answer === 'string' ? { optionId: answer } : answer),
      promptId,
      signal: this.abort.signal
    })
  }

  readPrompt = (
    host: ExternalConversationHost,
    key: ConversationKey,
    promptId: string
  ): Promise<RichConversationPrompt | null> =>
    readRichConversationPrompt(host, this.deps.store, key, promptId)

  turnAskerIds = (host: ExternalConversationHost, key: ConversationKey): string[] =>
    readConversationTurnAskerIds(host, this.deps.store, key)

  /** Receipted like a send, so a retried delivery never cancels twice. */
  cancel(
    host: ExternalConversationHost,
    key: ConversationKey,
    id: string,
    turnId?: number,
    stillCurrent?: () => boolean
  ): Promise<Delivery> {
    const seam = { ...this.deps, chain: this.chain }
    const args = turnId === undefined ? [] : [turnId]
    // A Stop bound to a turn never lands on a later one.
    const turnIsCurrent = () =>
      (stillCurrent?.() ?? true) &&
      (turnId === undefined ||
        this.replyTarget(findLink(this.deps.store, key)?.link.paneKey ?? '')?.turnId === turnId)
    return this.deps.receipts.run(key, id, 'connector.cancel', args, () =>
      cancelConversation(host, seam, key, this.abort.signal, turnIsCurrent)
    )
  }

  /** Whether the chat's running turn is its conversation's, so workers it starts report there too: a
   *  turn the owner typed that the Slack mirror posted to the thread is the thread's ask as well. */
  conversationTurn(chats: ConversationChatHost | undefined, sessionId: string): boolean {
    const linked = findLinkForSession(this.deps.store, sessionId)
    return Boolean(
      linked &&
      (conversationOwnsTurn(linked.link, this.turnFacts(chats)) ||
        this.deps.slackMirror?.()?.turnPosted(sessionId))
    )
  }

  linkForSession = (sessionId: string) => findLinkForSession(this.deps.store, sessionId)?.link

  private turnFacts(chats: ConversationChatHost | undefined) {
    return chatTurnFacts(chats, this.deps.store, (id) => this.chatDeliveries.pending(id))
  }

  /** Null unless a watch runs (replies need the connector) and the chat is linked. */
  replyTarget(paneKey: string): ReturnType<ConversationEvents['replyTarget']> {
    return this.events?.replyTarget(paneKey) ?? null
  }

  watchLocal(host: ExternalConversationHost, listener: ConversationWatchListener): () => void {
    let release = this.watch(host, listener)
    const restart = () => {
      release = this.watch(host, listener)
    }
    this.localWatches.add(restart)
    return () => (this.localWatches.delete(restart), release())
  }

  /** A snapshot of every linked conversation first, then its events; returns the release. */
  watch(host: ExternalConversationHost, listener: ConversationWatchListener): () => void {
    if (this.abort.signal.aborted) {
      throw new Error('connectors_disabled')
    }
    this.events ??= watchConversationEvents(
      this.deps,
      host,
      this.chatDeliveries,
      this.turnFacts(host.chat)
    )
    this.chatDeliveries.stopFollowing()
    const release = this.events.watch(listener)
    this.deps.watched?.()
    return release
  }

  /** A turn end held for the owner's Slack posts, told now; false while nothing watches. */
  tellTurnEnd(event: Parameters<ConversationEvents['tell']>[0]): boolean {
    return this.events?.tell(event) ?? false
  }

  /** A bot's conversation is a native chat, which starts whether or not status hooks are on. */
  async start(
    host: ExternalConversationHost,
    key: ConversationKey,
    deliveryId: string,
    input: ConnectorStartInput
  ): Promise<ConversationStart> {
    const { agent, target, prompt, ...message } = input
    const run = () =>
      this.chain.enqueue(conversationId(key), async (signal) => {
        if (!isBotAgent(agent)) {
          return refused('unsupported_agent')
        }
        const deliverySignal = message.signal ? AbortSignal.any([signal, message.signal]) : signal
        deliverySignal.throwIfAborted()
        const delivered = { ...message, text: prompt, deliveryId }
        const chat = await botChatFor(
          this.deps.store,
          host.bots,
          key,
          target,
          delivered,
          deliverySignal
        )
        return 'outcome' in chat
          ? chat
          : this.deliverToChat(host, key, chat, delivered, deliverySignal).then((result) =>
              this.goneChats.settle(key, result)
            )
      })
    const initial = await this.deps.receipts.run(
      key,
      deliveryId,
      'connector.start',
      [agent, target, prompt],
      run
    )
    return { conversation: key, initial }
  }

  send(
    host: ExternalConversationHost,
    key: ConversationKey,
    deliveryId: string,
    message: ConnectorMessage
  ): Promise<Delivery> {
    const id = conversationId(key)
    return this.deps.receipts.run(key, deliveryId, 'connector.send', [message.text], () => {
      const queued = findLink(this.deps.store, key)
      if (queued) {
        this.linked.set(id, { key, worktreeId: queued.workspace.worktreeId })
      }
      return this.chain.enqueue(id, async (signal) => {
        const linked = findLink(this.deps.store, key)
        if (!linked) {
          throw new Error('external_conversation_not_found')
        }
        const delivered = await this.deliver(host, key, linked, { ...message, deliveryId }, signal)
        return this.goneChats.settle(key, delivered)
      })
    })
  }

  /** Its delivery receipts: what an earlier process's received delivery came to (never run again),
   *  and the receipts a batch's later sends settle through (connector-delivery-batches). */
  get receipts(): DeliveryReceipts {
    return this.deps.receipts
  }

  /** The chat a conversation is linked to on this host, if any. */
  linkedChat(key: ConversationKey, botId?: string) {
    return findConversationChat(this.deps.store, key, botId)
  }

  /**
   * Links an event's conversation to the chat its automation run already started, as a delivery would:
   * the turn's replies and final message go to the event's thread. False once connectors are off.
   */
  adoptRun(key: ConversationKey, chat: LinkableChat, text: string): boolean {
    if (this.abort.signal.aborted) {
      return false
    }
    try {
      this.chatDeliveries.adopt(key, chat, text)
    } catch (error) {
      console.warn('[connectors] could not link an automation run to its thread', error)
      return false
    }
    this.linked.set(conversationId(key), { key, worktreeId: chat.worktreeId })
    return true
  }

  /** Links a conversation to an existing native chat, which runs only on this host. */
  linkChat(key: ConversationKey, chat: LinkableChat, text?: string, asker?: ConnectorAsker): void {
    linkConversationChat(this.deps, this.events, key, chat, this.abort.signal, text, asker)
  }

  /** Which side began the chat's latest turn, as its host admitted the message. */
  messageAdmitted(message: AdmittedMessage): void {
    if (recordAdmittedTurn(this.deps, message)) {
      this.deps.slackMirror?.()?.admitted(message)
    }
  }

  private unlinked(dropped: LinkedConversation): void {
    this.linked.delete(conversationId(dropped.link))
    this.events?.unlinked(dropped)
    this.deps.onLinked?.()
  }

  private async deliverToChat(
    host: ExternalConversationHost,
    key: ConversationKey,
    chat: LinkableChat,
    message: ConnectorMessage & { deliveryId: string },
    signal: AbortSignal
  ): Promise<Delivery> {
    this.linked.set(conversationId(key), { key, worktreeId: chat.worktreeId })
    await reconcileBotChannelPermission(this.deps.store, host, key, chat)
    // A bot's request (and any carried follow-ups) may list images; they go with its words.
    const images =
      message.images ?? (await fetchAskerImages(this.deps.askerImages, chat, key, message, signal))
    const delivered = await this.chatDeliveries.deliver(host.chat, key, chat, {
      ...message,
      signal,
      ...(images.length > 0 ? { images } : {})
    })
    // Its outbox row may have committed even when the send was then rejected: watch from now on.
    if (message.reply) {
      this.deps.replyAdmitted?.(chat.sessionId)
    }
    // A new conversation's link is written only once its chat took the message, after admission.
    if (delivered.outcome !== 'refused') {
      recordLastTurn(this.deps, key, 'conversation', {
        worktreeId: chat.worktreeId,
        sshHostId: null
      })
    }
    return delivered
  }

  private async deliver(
    host: ExternalConversationHost,
    key: ConversationKey,
    { workspace, link }: LinkedConversation,
    message: ConnectorMessage & { deliveryId: string },
    signal: AbortSignal
  ): Promise<Delivery> {
    const chat = link.bot
      ? await botChatFor(this.deps.store, host.bots, key, link.bot, message, signal)
      : linkedChat(workspace.worktreeId, link)
    return 'outcome' in chat
      ? chat
      : ((await resumeRefusal(message, host.chat, chat.sessionId, { workspace, link })) ??
          this.deliverToChat(host, key, chat, message, signal))
  }
}
