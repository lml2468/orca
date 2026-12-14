import { BoundedMap } from '../../../shared/collections/bounded-map'
import { runKeyedSerializedOperation } from '../../../shared/concurrency/keyed-serialized-operations'
import type { OctoCardAction } from '../protocol/octo-card-wire'
import type { OctoCardActionOutcome, OctoConnection } from '../protocol/octo-connection'

const SEEN_EVENT_TTL_MS = 30 * 60 * 1_000

export class OctoActionQueue {
  private readonly seenEvents = new BoundedMap<string, number>({ maxEntries: 2048 })
  private readonly inFlight = new Map<string, Promise<OctoCardActionOutcome>>()
  private readonly cardQueues = new Map<string, Promise<void>>()

  async run(
    connection: OctoConnection,
    action: OctoCardAction,
    dispatch: () => Promise<OctoCardActionOutcome>
  ): Promise<OctoCardActionOutcome> {
    const { binding } = connection
    if (action.spaceId !== undefined && action.spaceId !== binding.spaceId) {
      return 'ignored'
    }
    const key = `${binding.id}:${action.eventId}`
    if ((this.seenEvents.get(key) ?? 0) > Date.now()) {
      return 'settled'
    }
    const pending = this.inFlight.get(key)
    if (pending) {
      return pending
    }
    const operation = runKeyedSerializedOperation(
      this.cardQueues,
      `octo-card:${binding.id}:${action.messageId}`,
      dispatch
    )
    this.inFlight.set(key, operation)
    try {
      const outcome = await operation
      if (outcome !== 'retry_later') {
        this.seenEvents.set(key, Date.now() + SEEN_EVENT_TTL_MS)
      }
      return outcome
    } finally {
      this.inFlight.delete(key)
    }
  }
}
