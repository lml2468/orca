// Emits periodic /v1/bot/typing indicators until a progress card opens, a prompt waits, or the turn ends.
import { setTimeout as delay } from 'node:timers/promises'
import { OctoHttpError } from '../protocol/octo-api'
import type { OctoConnection } from '../protocol/octo-connection'

const TYPING_INTERVAL_MS = 5_000

export function startOctoTurnTypingLoop(
  connection: OctoConnection,
  channelType: 1 | 2 | 5,
  channelId: string,
  isCurrent: () => boolean
): () => void {
  const stop = new AbortController()
  let stopped = false
  const signal = AbortSignal.any([connection.signal, stop.signal])
  void (async () => {
    while (!signal.aborted && !stopped && isCurrent()) {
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
  })().catch(() => undefined)
  return () => {
    if (!stopped) {
      stopped = true
      stop.abort()
    }
  }
}
