import { setTimeout as delay } from 'node:timers/promises'
import type { ConversationWatchListener } from '../external-conversations/external-conversation-events'
import type { ExternalConversationSeam } from '../external-conversations/external-conversation-seam'
import type { ConversationPane } from '../external-conversations/external-conversation-types'
import { OctoHttpError } from './octo-api'
import type { OctoConnection } from './octo-connection'
import { parseOctoAddress } from './octo-messages'

const TYPING_INTERVAL_MS = 5_000

async function sendTyping(
  connection: OctoConnection,
  channelType: number,
  channelId: string,
  isCurrent: () => boolean,
  signal: AbortSignal
): Promise<void> {
  while (!signal.aborted && isCurrent()) {
    const session = connection.dispatchSignal
    let wait = TYPING_INTERVAL_MS
    if (session) {
      try {
        await connection.api.typing(channelType, channelId, AbortSignal.any([signal, session]))
      } catch (error) {
        if (error instanceof OctoHttpError) {
          wait = Math.max(wait, error.retryAfterMs)
        }
      }
    }
    await delay(Math.min(2 ** 31 - 1, wait), undefined, { signal, ref: false })
  }
}

export function watchOctoTyping(
  connection: OctoConnection,
  seam: Pick<ExternalConversationSeam, 'replyTarget'>
): ConversationWatchListener {
  const active = new Map<string, { paneKey: string; turnId: number; stop: AbortController }>()
  const start = ({ conversation, paneKey }: ConversationPane, turnId: number) => {
    if (conversation.source !== 'octo' || connection.signal.aborted) {
      return
    }
    const { externalId } = conversation
    const [bindingId, channelType, channelId] = parseOctoAddress(externalId)
    if (bindingId !== connection.binding.id) {
      return
    }
    const previous = active.get(externalId)
    if (previous?.paneKey === paneKey && previous.turnId === turnId) {
      return
    }
    previous?.stop.abort()
    const stop = new AbortController()
    active.set(externalId, { paneKey, turnId, stop })
    const signal = AbortSignal.any([connection.signal, stop.signal])
    const isCurrent = () => {
      const target = seam.replyTarget(paneKey)
      return (
        target?.key.source === 'octo' &&
        target.key.externalId === externalId &&
        target.turnId === turnId
      )
    }
    void sendTyping(connection, channelType, channelId, isCurrent, signal)
      .catch(() => undefined)
      .finally(() => {
        if (active.get(externalId)?.stop === stop) {
          active.delete(externalId)
        }
      })
  }

  return (event) => {
    if (event.kind === 'snapshot') {
      active.forEach(({ stop }) => stop.abort())
      active.clear()
      for (const turn of event.conversations) {
        if (turn.working && turn.turnId !== null) {
          start(turn, turn.turnId)
        }
      }
    } else if (event.kind === 'turn-started') {
      start(event, event.at)
    } else if (
      event.conversation.source === 'octo' &&
      (event.kind === 'turn-ended' || event.kind === 'unlinked')
    ) {
      const { externalId } = event.conversation
      const turn = active.get(externalId)
      if (
        turn?.paneKey === event.paneKey &&
        (event.kind === 'unlinked' ||
          (event.turnId === null ? event.at >= turn.turnId : event.turnId === turn.turnId))
      ) {
        turn.stop.abort()
        active.delete(externalId)
      }
    }
  }
}
