import { setTimeout as delay } from 'node:timers/promises'
import type { OctoBindingView } from '../../shared/bots/octo-connector'
import { OctoApi, OctoHttpError } from './octo-api'
import { connectionFailure } from './octo-connection-error'
import type { OctoBinding, OctoInbox } from './octo-inbox-ops'
import {
  fromOctoEvent,
  normalizeOctoMessage,
  octoParentGroup,
  type OctoMessage
} from './octo-messages'
import { registerBot } from './octo-registration'
import { WukongConnection } from './wukong-connection'

export const OCTO_REQUEST_LIFETIME = 24 * 60 * 60
const RECOVERY_PAGES = 20

export type OctoConnectionState = OctoBindingView['connection']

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
}

export class OctoConnection {
  readonly api: OctoApi
  private readonly stop = new AbortController()
  readonly signal = this.stop.signal
  private socket: WukongConnection | null = null
  private ready = false

  constructor(
    readonly binding: OctoBinding,
    private readonly token: string,
    private readonly deps: OctoConnectionDeps
  ) {
    this.api = new OctoApi(binding.apiUrl, token, binding.spaceId)
  }

  get canDispatch(): boolean {
    return this.ready && !this.signal.aborted && this.deps.isActive()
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

  private async recover(signal: AbortSignal): Promise<void> {
    for (let pass = 0; pass < 2; pass++) {
      let cursor = 0
      for (let page = 0; ; page++) {
        signal.throwIfAborted()
        const events = await this.api.events(cursor, signal)
        for (const event of events) {
          signal.throwIfAborted()
          if (event.event_id <= cursor) {
            continue
          }
          cursor = event.event_id
          if (event.message === undefined) {
            continue
          }
          const message = fromOctoEvent(event.message, this.binding.robotId)
          await (message
            ? this.take(message)
            : this.deps.inbox.ignoreEvent(this.binding.id, event.event_id))
          await this.api.ack(event.event_id, signal)
        }
        if (events.length < 50) {
          break
        }
        if (page % RECOVERY_PAGES === RECOVERY_PAGES - 1) {
          await delay(250, undefined, { signal })
        }
      }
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
        await this.recover(signal)
        signal.throwIfAborted()
        this.ready = true
        failures = 0
        this.deps.onState('connected')
        this.deps.onReady()
        await delay(2 ** 30, undefined, { signal })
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
        this.ready = false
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
