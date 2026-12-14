// Streams turn progress cards and serialized prompt cards from ExternalConversationSeam.watchLocal.
import { runKeyedSerializedOperation } from '../../../shared/concurrency/keyed-serialized-operations'
import type { ConversationWatchListener } from '../../external-conversations/external-conversation-events'
import type { ExternalConversationHost } from '../../external-conversations/external-conversation-host'
import { summarizeRichPromptFallback } from '../../external-conversations/external-conversation-rich-prompts'
import type { ExternalConversationSeam } from '../../external-conversations/external-conversation-seam'
import type { ConversationPane } from '../../external-conversations/external-conversation-types'
import { formatOctoPromptFallbackCopy } from '../delivery/octo-reply-copy'
import {
  octoReplyEffect,
  postOctoEffect,
  postOctoEffectWithReceipt
} from '../delivery/octo-reply-effects'
import type { OctoInbox } from '../inbox/octo-inbox-ops'
import type { OctoConnection } from '../protocol/octo-connection'
import { parseOctoAddress } from '../protocol/octo-messages'
import {
  buildOctoPromptCard,
  buildSettledOctoPromptCard,
  parseOctoPromptCardMeta
} from './octo-prompt-cards'
import { octoTurn } from './octo-turn'
import { OctoReasoningTurnSession } from './octo-reasoning-turn-session'

const CARD_BINDING_TTL_SEC = 24 * 60 * 60

type OctoPresentation = {
  connection: OctoConnection
  host: ExternalConversationHost
  seam: ExternalConversationSeam
  inbox: OctoInbox
  publish: () => void
}

export function subscribeOctoPresentation(deps: OctoPresentation) {
  const listener = watchOctoConversationPresentation(deps)
  const subscribe = () => deps.seam.watchLocal(deps.host, (event) => listener(event))
  let release = subscribe()
  return {
    refresh() {
      if (deps.connection.canDispatch) {
        const previous = release
        release = subscribe()
        previous()
      }
    },
    dispose: () => release()
  }
}

export function watchOctoConversationPresentation(
  deps: OctoPresentation
): ConversationWatchListener {
  const { connection, host, seam, inbox, publish } = deps
  const { binding } = connection
  const allowedOperatorsFor = (externalId: string, channelType: 1 | 2 | 5): string[] => {
    if (channelType === 1) {
      return [binding.ownerUid]
    }
    const askers = seam.turnAskerIds(host, { source: 'octo', externalId })
    return [
      binding.ownerUid,
      ...askers.filter((uid) => uid !== binding.ownerUid && binding.groupUserIds.includes(uid))
    ]
  }
  const activeTurns = new Map<string, OctoReasoningTurnSession>()
  // Serializes snapshot and live prompt publications per conversation so duplicate prompt cards cannot race.
  const promptQueues = new Map<string, Promise<void>>()

  const startTurn = ({ conversation, paneKey }: ConversationPane, turnId: number) => {
    if (conversation.source !== 'octo' || connection.signal.aborted) {
      return
    }
    const { externalId } = conversation
    const [bindingId, channelType, channelId] = parseOctoAddress(externalId)
    if (bindingId !== connection.binding.id) {
      return
    }
    const previous = activeTurns.get(externalId)
    if (previous?.paneKey === paneKey && previous.turnId === turnId) {
      return
    }
    previous?.dispose()
    const isCurrent = () => {
      const target = seam.replyTarget(paneKey)
      return (
        target?.key.source === 'octo' &&
        target.key.externalId === externalId &&
        target.turnId === turnId
      )
    }
    activeTurns.set(
      externalId,
      new OctoReasoningTurnSession(
        connection,
        inbox,
        publish,
        externalId,
        paneKey,
        turnId,
        channelType,
        channelId,
        () => allowedOperatorsFor(externalId, channelType),
        isCurrent
      )
    )
  }

  const settlePromptCards = (
    externalId: string,
    promptId: string | null,
    summary: string,
    endedAt?: number
  ) =>
    runKeyedSerializedOperation(promptQueues, `octo-prompt:${externalId}`, async () => {
      const cards = promptId
        ? await inbox.findCardBindingsByTarget(connection.binding.id, 'prompt', promptId)
        : await inbox.listCardBindingsForConversation(connection.binding.id, externalId, 'prompt')
      for (const entry of cards) {
        if (entry.externalId !== externalId) {
          continue
        }
        const meta = parseOctoPromptCardMeta(entry.metaJson)
        if (endedAt !== undefined && meta?.turnId && meta.turnId > endedAt) {
          continue
        }
        await inbox.deleteCardBinding(connection.binding.id, entry.cardMessageId)
        if (!meta) {
          continue
        }
        try {
          await connection.api.editInteractiveCard(
            entry.channelType,
            entry.channelId,
            entry.cardMessageId,
            buildSettledOctoPromptCard(meta, summary),
            entry.cardSeq + 1,
            connection.signal
          )
        } catch {
          // The card is already inactive even if OCTO cannot update its display.
        }
      }
    })

  const presentPrompt = (pane: ConversationPane, promptId: string) =>
    runKeyedSerializedOperation(
      promptQueues,
      `octo-prompt:${pane.conversation.externalId}`,
      async () => {
        const { externalId } = pane.conversation
        const [bindingId, channelType, channelId] = parseOctoAddress(externalId)
        if (bindingId !== connection.binding.id || !connection.canDispatch) {
          return
        }
        const existing = await inbox.findCardBindingsByTarget(
          connection.binding.id,
          'prompt',
          promptId
        )
        if (existing.some((entry) => entry.externalId === externalId)) {
          return
        }
        const capabilities = await connection.api
          .cardCapabilities(connection.signal)
          .catch(() => null)
        const rich = await seam.readPrompt(host, pane.conversation, promptId)
        const turn = octoTurn(seam, host, externalId, binding.botId)
        if (!connection.canDispatch || !rich || turn?.paneKey !== pane.paneKey) {
          return
        }
        const allowedUids = allowedOperatorsFor(externalId, channelType)
        if (
          capabilities?.interactionEnabled &&
          (rich.kind === 'approval' || rich.kind === 'question')
        ) {
          const built = buildOctoPromptCard(rich, capabilities)
          if (built) {
            const effect = octoReplyEffect(externalId, `prompt-card:${promptId}`)
            const sent = await postOctoEffectWithReceipt(
              connection,
              inbox,
              { type: channelType, id: channelId },
              effect,
              () => ({
                type: 17,
                profile: 'octo/v2',
                card_version: '1.5',
                card: built.card,
                card_seq: 1
              }),
              publish
            )
            if (sent.result === 'uncertain') {
              return
            }
            if (sent.result === 'sent' && sent.messageId) {
              await inbox.saveCardBinding({
                binding: connection.binding.id,
                cardMessageId: sent.messageId,
                externalId,
                channelType,
                channelId,
                kind: 'prompt',
                targetId: promptId,
                allowedUids,
                metaJson: JSON.stringify({
                  ...built.meta,
                  sessionId: turn.sessionId,
                  turnItemId: turn.turnItemId,
                  turnId: turn.turnId
                }),
                cardSeq: 1,
                expiresAt: Math.floor(Date.now() / 1000) + CARD_BINDING_TTL_SEC
              })
              return
            }
          }
        }
        const fallbackText = formatOctoPromptFallbackCopy(summarizeRichPromptFallback(rich))
        await postOctoEffect(
          connection,
          inbox,
          { type: channelType, id: channelId },
          octoReplyEffect(externalId, `prompt-fallback:${promptId}`),
          () => ({ type: 1, content: fallbackText }),
          publish
        )
      }
    )

  return (event) => {
    if (event.kind === 'snapshot') {
      activeTurns.forEach((turn) => turn.dispose())
      activeTurns.clear()
      for (const item of event.conversations) {
        if (item.conversation.source !== 'octo') {
          continue
        }
        if (item.working && item.turnId !== null) {
          startTurn(item, item.turnId)
        }
        if (item.prompt?.raisedBy === 'conversation') {
          activeTurns.get(item.conversation.externalId)?.onPromptWaiting()
          void presentPrompt(item, item.prompt.promptId).catch(() => undefined)
        }
      }
      return
    }
    if (event.conversation.source !== 'octo') {
      return
    }
    const { externalId } = event.conversation
    if (event.kind === 'turn-started') {
      startTurn(event, event.at)
    } else if (event.kind === 'activity') {
      const turn = activeTurns.get(externalId)
      if (turn && turn.paneKey === event.paneKey && turn.turnId === event.turnId) {
        turn.onActivity(event.text, event.steps)
      }
    } else if (event.kind === 'workers') {
      const turn = activeTurns.get(externalId)
      if (turn && turn.paneKey === event.paneKey) {
        turn.onWorkers(event.active, event.open)
      }
    } else if (event.kind === 'prompt' && event.prompt.raisedBy === 'conversation') {
      const turn = activeTurns.get(externalId)
      if (event.answered) {
        turn?.onPromptCleared()
        const note = event.answeredWith
          ? `已在 Orca 中处理：${event.answeredWith}`
          : '该确认已在 Orca 中处理'
        void settlePromptCards(externalId, event.prompt.promptId, note).catch(() => undefined)
      } else {
        turn?.onPromptWaiting()
        void presentPrompt(event, event.prompt.promptId).catch(() => undefined)
      }
    } else if (event.kind === 'turn-ended' || event.kind === 'unlinked') {
      const turn = activeTurns.get(externalId)
      if (
        turn?.paneKey === event.paneKey &&
        (event.kind === 'unlinked' ||
          (event.turnId === null ? event.at >= turn.turnId : event.turnId === turn.turnId))
      ) {
        if (event.kind === 'unlinked') {
          turn.dispose()
        } else {
          const terminalPhase =
            event.stopReason === 'success' || (event.stopReason === null && !event.failure)
              ? 'completed'
              : event.stopReason === 'cancellation' || event.stopReason === 'superseded'
                ? 'stopped'
                : 'error'
          turn.finish(terminalPhase, event.failure)
        }
        activeTurns.delete(externalId)
      }
      void settlePromptCards(
        externalId,
        null,
        '本轮会话已结束',
        event.kind === 'turn-ended' ? (event.turnId ?? event.at) : undefined
      ).catch(() => undefined)
    }
  }
}
