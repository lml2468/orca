// Maintains one Octo bot's WuKong WebSocket + /v1/bot/events long-polling loop with at-least-once event acking.
import { setTimeout as delay } from 'node:timers/promises'
import type { OctoBindingView } from '../../../shared/bots/octo-connector'
import type { OctoBinding, OctoInbox } from '../inbox/octo-inbox-ops'
import { WukongConnection } from '../wukong/wukong-connection'
import { OctoApi, OctoHttpError } from './octo-api'
import {
  isOctoWsBotEventFrame,
  parseOctoEventCardAction,
  parseOctoWsCardAction,
  type OctoCardAction
} from './octo-card-wire'
import { connectionFailure } from './octo-connection-error'
import { recoverOctoBotEvents } from './octo-event-recovery'
import {
  fromOctoEvent,
  normalizeOctoMessage,
  octoParentGroup,
  type OctoMessage
} from './octo-messages'
import { registerBot } from './octo-registration'

export const OCTO_REQUEST_LIFETIME = 24 * 60 * 60
const BOT_HEARTBEAT_MS = 30_000
const BOT_EVENT_LONG_POLL_SECONDS = 25

export type OctoConnectionState = OctoBindingView['connection']
export type OctoCardActionOutcome = 'settled' | 'ignored' | 'retry_later'

export function octoEligible(
  binding: OctoBinding,
  message: OctoMessage,
  now = Date.now() / 1000
): boolean {
  if (
    message.timestamp < Math.max(binding.notBefore, now - OCTO_REQUEST_LIFETIME) ||
    message.timestamp > now + 300 ||
    (message.spaceId !== undefined && message.spaceId !== binding.spaceId)
  ) {
    return false
  }
  const group = octoParentGroup(message)
  const isOwner = message.from === binding.ownerUid
  if (group === null) {
    return isOwner
  }
  return (
    Boolean(group) && message.mentioned && (isOwner || binding.groupUserIds.includes(message.from))
  )
}

type OctoConnectionDeps = {
  inbox: OctoInbox
  isActive: () => boolean
  onReady: () => void
  onState: (state: OctoConnectionState) => void
  onCardAction?: (
    connection: OctoConnection,
    action: OctoCardAction
  ) => Promise<OctoCardActionOutcome> | OctoCardActionOutcome
}

export class OctoConnection {
  readonly api: OctoApi
  private readonly stop = new AbortController()
  readonly signal = this.stop.signal
  private socket: WukongConnection | null = null
  private readySignal: AbortSignal | null = null

  constructor(
    readonly binding: OctoBinding,
    private readonly token: string,
    private readonly deps: OctoConnectionDeps
  ) {
    this.api = new OctoApi(binding.apiUrl, token, binding.spaceId)
  }

  get canDispatch(): boolean {
    return this.dispatchSignal !== null
  }

  get dispatchSignal(): AbortSignal | null {
    return this.readySignal && !this.readySignal.aborted && this.deps.isActive()
      ? this.readySignal
      : null
  }

  close(): void {
    this.stop.abort()
    void this.socket?.close()
  }

  requireCredentials(): void {
    this.deps.onState('needs_credentials')
    this.close()
  }

  private take(message: OctoMessage): Promise<void> {
    return this.deps.inbox.take(this.binding, message, octoEligible(this.binding, message))
  }

  private async dispatchCardAction(action: OctoCardAction): Promise<OctoCardActionOutcome> {
    if (!this.deps.onCardAction) {
      return 'ignored'
    }
    try {
      return await this.deps.onCardAction(this, action)
    } catch (error) {
      if (error instanceof OctoHttpError && error.status === 401) {
        this.requireCredentials()
      }
      return 'retry_later'
    }
  }

  private async pollEvents(initialCursor: number, signal: AbortSignal): Promise<void> {
    let cursor = initialCursor
    let failures = 0
    while (!signal.aborted && this.deps.isActive()) {
      const startedAt = Date.now()
      try {
        const events = await this.api.events(cursor, signal, BOT_EVENT_LONG_POLL_SECONDS)
        const ordered = [...events].sort((a, b) => a.event_id - b.event_id)
        let deferredFloor: number | null = null
        for (const event of ordered) {
          signal.throwIfAborted()
          if (event.event_id <= cursor) {
            continue
          }
          if (event.message !== undefined) {
            const message = fromOctoEvent(event.message, this.binding.robotId)
            if (message) {
              await this.take(message)
              if (this.canDispatch) {
                this.deps.onReady()
              }
            } else {
              await this.deps.inbox.ignoreEvent(this.binding.id, event.event_id)
            }
            await this.api.ack(event.event_id, signal).catch(() => undefined)
            if (deferredFloor === null) {
              cursor = event.event_id
            }
            continue
          }
          const action = parseOctoEventCardAction(event)
          if (action) {
            const outcome = await this.dispatchCardAction(action)
            if (outcome === 'retry_later') {
              // Keep cursor before the first unacked event so the next poll replays it.
              deferredFloor ??= event.event_id - 1
              continue
            }
            await this.api.ack(event.event_id, signal).catch(() => undefined)
          }
          if (deferredFloor === null) {
            cursor = event.event_id
          }
        }
        if (deferredFloor !== null) {
          cursor = Math.max(0, deferredFloor)
          await delay(1_500, undefined, { signal, ref: false })
        }
        failures = 0
        if (ordered.length === 0 && Date.now() - startedAt < 500) {
          await delay(2_000, undefined, { signal, ref: false })
        }
      } catch (error) {
        if (signal.aborted) {
          return
        }
        if (error instanceof OctoHttpError) {
          if (error.status === 401) {
            throw error
          }
          if (error.status === 404 || error.status === 410) {
            return
          }
        }
        const retryAfter = error instanceof OctoHttpError ? error.retryAfterMs : 0
        const backoff = Math.min(30_000, 2_000 * 2 ** Math.min(failures++, 4))
        await delay(Math.min(2 ** 31 - 1, Math.max(retryAfter, backoff)), undefined, {
          signal,
          ref: false
        })
      }
    }
  }

  private async heartbeat(signal: AbortSignal): Promise<void> {
    while (!signal.aborted && this.deps.isActive()) {
      let wait = BOT_HEARTBEAT_MS
      try {
        await this.api.heartbeat(signal)
      } catch (error) {
        if (error instanceof OctoHttpError) {
          if (error.status === 401) {
            throw error
          }
          wait = Math.max(wait, error.retryAfterMs)
        }
      }
      await delay(Math.min(2 ** 31 - 1, wait), undefined, { signal, ref: false })
    }
  }

  async run(): Promise<void> {
    let failures = 0
    while (!this.signal.aborted && this.deps.isActive()) {
      const session = new AbortController()
      const signal = AbortSignal.any([session.signal, this.signal])
      let retryAfterMs = 0
      this.deps.onState('connecting')
      this.socket = new WukongConnection(
        async (raw) => {
          if (signal.aborted || !this.deps.isActive()) {
            return false
          }
          if (isOctoWsBotEventFrame(raw)) {
            const action = parseOctoWsCardAction(raw, this.binding.robotId, this.binding.spaceId)
            if (
              action &&
              (!this.canDispatch || (await this.dispatchCardAction(action)) === 'retry_later')
            ) {
              return false
            }
            return !signal.aborted && this.deps.isActive()
          }
          const message = normalizeOctoMessage(raw, this.binding.robotId)
          if (message) {
            await this.take(message)
          }
          if (this.canDispatch) {
            this.deps.onReady()
          }
          return !signal.aborted && this.deps.isActive()
        },
        (error) => session.abort(error)
      )
      try {
        const registration = await registerBot(this.binding.apiUrl, this.token, signal)
        if (registration.robot_id !== this.binding.robotId) {
          this.deps.onState('needs_credentials')
          return
        }
        await this.socket.connect(registration)
        this.deps.onState('recovering')
        const recovered = await recoverOctoBotEvents({
          api: this.api,
          binding: this.binding,
          inbox: this.deps.inbox,
          take: (msg) => this.take(msg),
          signal
        })
        signal.throwIfAborted()
        this.readySignal = signal
        failures = 0
        this.deps.onState('connected')
        this.deps.onReady()
        let pollCursor = recovered.cursor
        for (const { eventId, action } of recovered.actions) {
          if (signal.aborted || !this.canDispatch) {
            pollCursor = Math.min(pollCursor, Math.max(0, eventId - 1))
            break
          }
          const outcome = await this.dispatchCardAction(action)
          if (outcome === 'retry_later') {
            pollCursor = Math.min(pollCursor, Math.max(0, eventId - 1))
            continue
          }
          await this.api.ack(eventId, signal).catch(() => undefined)
        }
        await Promise.all([this.heartbeat(signal), this.pollEvents(pollCursor, signal)])
      } catch (error) {
        if (this.signal.aborted) {
          return
        }
        const failure = connectionFailure(session.signal.aborted ? session.signal.reason : error)
        if (
          !failure.retryable ||
          (error instanceof OctoHttpError && (error.status === 401 || error.status === 403))
        ) {
          this.deps.onState('needs_credentials')
          return
        }
        retryAfterMs = error instanceof OctoHttpError ? error.retryAfterMs : failure.retryAfterMs
        this.deps.onState('offline')
        failures++
      } finally {
        this.readySignal = null
        session.abort()
        await this.socket.close()
        this.socket = null
      }
      const backoff = Math.min(60_000, 1000 * 2 ** Math.min(failures, 6))
      await delay(Math.min(2 ** 31 - 1, Math.max(retryAfterMs, backoff)), undefined, {
        signal: this.signal
      }).catch(() => undefined)
    }
  }
}
