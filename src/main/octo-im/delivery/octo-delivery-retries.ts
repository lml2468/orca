import { setTimeout as delay } from 'node:timers/promises'
import type { OctoOrcaDelivery } from './octo-orca-delivery'
import { OctoHttpError } from '../protocol/octo-api'
import type { OctoConnection } from '../protocol/octo-connection'

export class OctoDeliveryRetries {
  private readonly pending = new Map<string, { delay: number; waiting: boolean }>()

  constructor(
    private readonly connection: OctoConnection,
    private readonly wake: () => void
  ) {}

  blocked(): string[] {
    return [...this.pending].filter(([, retry]) => retry.waiting).map(([id]) => id)
  }

  async run(id: string, deliver: () => Promise<void>): Promise<void> {
    const previous = this.pending.get(id)
    if (previous?.waiting) {
      return
    }
    try {
      await deliver()
      this.pending.delete(id)
    } catch (error) {
      if (error instanceof OctoHttpError && [401, 429].includes(error.status)) {
        throw error
      }
      if (this.connection.signal.aborted) {
        return
      }
      const delay = Math.min(60_000, (previous?.delay ?? 500) * 2)
      const wait = Math.min(
        2 ** 31 - 1,
        Math.max(delay, error instanceof OctoHttpError ? error.retryAfterMs : 0)
      )
      const retry = { delay, waiting: true }
      this.pending.set(id, retry)
      setTimeout(() => {
        retry.waiting = false
        if (this.connection.canDispatch) {
          this.wake()
        }
      }, wait).unref()
    }
  }
}

export async function drainOctoDelivery(
  delivery: OctoOrcaDelivery,
  connection: OctoConnection
): Promise<void> {
  let backoff = 1000
  while (connection.canDispatch) {
    try {
      if (!(await delivery.drain(connection))) {
        return
      }
      backoff = 1000
    } catch (error) {
      if (!connection.canDispatch) {
        return
      }
      if (error instanceof OctoHttpError && error.status === 401) {
        connection.requireCredentials()
        return
      }
      const retryAfter = error instanceof OctoHttpError ? error.retryAfterMs : 0
      await delay(Math.min(2 ** 31 - 1, Math.max(backoff, retryAfter)), undefined, {
        signal: connection.signal
      }).catch(() => undefined)
      backoff = Math.min(backoff * 2, 60_000)
    }
  }
}
