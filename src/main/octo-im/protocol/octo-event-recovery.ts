// Replays unacknowledged Octo bot events on startup, paging messages into SQLite and retaining fresh card_action events.
import { setTimeout as delay } from 'node:timers/promises'
import type { OctoBinding, OctoInbox } from '../inbox/octo-inbox-ops'
import type { OctoApi } from './octo-api'
import { parseOctoEventCardAction, type OctoCardAction } from './octo-card-wire'
import { fromOctoEvent, type OctoMessage } from './octo-messages'

const RECOVERY_PAGES = 20
const CARD_ACTION_RECOVERY_MAX_AGE_SEC = 300

export async function recoverOctoBotEvents(deps: {
  api: OctoApi
  binding: OctoBinding
  inbox: OctoInbox
  take: (message: OctoMessage) => Promise<void>
  signal: AbortSignal
}): Promise<{ cursor: number; actions: { eventId: number; action: OctoCardAction }[] }> {
  const { api, binding, inbox, take, signal } = deps
  let maxCursor = 0
  const pendingActions = new Map<number, OctoCardAction>()
  const nowSec = Math.floor(Date.now() / 1000)
  for (let pass = 0; pass < 2; pass++) {
    let cursor = 0
    for (let page = 0; ; page++) {
      signal.throwIfAborted()
      const events = await api.events(cursor, signal)
      for (const event of events) {
        signal.throwIfAborted()
        if (event.event_id <= cursor) {
          continue
        }
        cursor = event.event_id
        if (event.event_id > maxCursor) {
          maxCursor = event.event_id
        }
        if (event.message === undefined) {
          const action = parseOctoEventCardAction(event)
          if (action) {
            if (
              action.actedAt !== undefined &&
              nowSec - action.actedAt > CARD_ACTION_RECOVERY_MAX_AGE_SEC
            ) {
              await api.ack(event.event_id, signal)
            } else {
              pendingActions.set(event.event_id, action)
            }
          }
          continue
        }
        const message = fromOctoEvent(event.message, binding.robotId)
        await (message ? take(message) : inbox.ignoreEvent(binding.id, event.event_id))
        await api.ack(event.event_id, signal)
      }
      if (events.length < 50) {
        break
      }
      if (page % RECOVERY_PAGES === RECOVERY_PAGES - 1) {
        await delay(250, undefined, { signal })
      }
    }
  }
  const actions = [...pendingActions.entries()]
    .sort(([a], [b]) => a - b)
    .map(([eventId, action]) => ({ eventId, action }))
  return { cursor: maxCursor, actions }
}
