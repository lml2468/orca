import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { OctoBindingInput, OctoBindingView } from '../../shared/bots/octo-connector'
import { getSecretStore } from '../../shared/secure-storage/secret-store'
import { runtimeConversationHost } from '../external-conversations/external-conversation-runtime-host'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { OctoApi, octoApiUrl } from './octo-api'
import { OCTO_REQUEST_LIFETIME, OctoConnection, type OctoConnectionState } from './octo-connection'
import { OctoInbox, type OctoBinding } from './octo-inbox'
import { OctoOrcaDelivery } from './octo-orca-delivery'

const nowSeconds = () => Math.floor(Date.now() / 1000)

export class DesktopOctoConnector {
  private readonly inbox: OctoInbox
  private readonly host
  private readonly delivery: OctoOrcaDelivery
  private readonly bindings = new Map<string, OctoBinding>()
  private readonly connections = new Map<string, OctoConnection>()
  private readonly states = new Map<string, OctoConnectionState>()
  private readonly work = new Map<string, { again: boolean }>()
  private readonly updates = new Map<string, Promise<unknown>>()
  private readonly releaseBotWatch: () => void
  private releaseConversationWatch: (() => void) | null = null
  private readonly tick: ReturnType<typeof setInterval>
  private closed = false

  constructor(
    private readonly runtime: OrcaRuntimeService,
    profile: string,
    private readonly isQuitting: () => boolean
  ) {
    this.inbox = new OctoInbox(join(profile, 'octo-connector.sqlite'))
    this.host = runtimeConversationHost(runtime)
    this.delivery = new OctoOrcaDelivery(runtime, this.host, this.inbox, () => this.publish())
    for (const binding of this.inbox.bindings()) {
      this.bindings.set(binding.botId, binding)
    }
    this.inbox.prune(nowSeconds() - 2 * OCTO_REQUEST_LIFETIME)
    this.releaseBotWatch = runtime.onBotsWritten(() => this.refresh())
    runtime.octoRepliesFilled = () => this.wakeAll()
    this.tick = setInterval(() => {
      this.refresh()
      this.wakeAll()
    }, 5000)
    this.tick.unref()
    this.refresh()
  }

  private botAvailable(id: string): boolean {
    return !this.closed && !this.isQuitting() && this.host.bots?.refusal(id) === null
  }

  private publish() {
    this.runtime.notifyBotsChanged({ kinds: ['settings'] })
  }

  private state(botId: string, status: OctoConnectionState) {
    if (this.states.get(botId) === status) {
      return
    }
    this.states.set(botId, status)
    this.publish()
  }

  status(botId: string): OctoBindingView | null {
    const binding = this.bindings.get(botId)
    if (!binding) {
      return null
    }
    return {
      apiUrl: binding.apiUrl,
      robotId: binding.robotId,
      botName: binding.botName,
      spaceId: binding.spaceId,
      ownerUid: binding.ownerUid,
      senders: binding.senders,
      groups: binding.groups,
      paused: binding.paused,
      connection: binding.paused ? 'paused' : (this.states.get(botId) ?? 'offline'),
      uncertainReplies: this.inbox.uncertain(binding.id)
    }
  }

  private mutate<T>(botId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.updates.get(botId) ?? Promise.resolve()
    const updated = previous.catch(() => undefined).then(operation)
    this.updates.set(botId, updated)
    return updated.finally(() => {
      if (this.updates.get(botId) === updated) {
        this.updates.delete(botId)
      }
    })
  }

  save(input: OctoBindingInput): Promise<OctoBindingView> {
    return this.mutate(input.botId, () => this.saveBinding(input))
  }

  private async saveBinding(input: OctoBindingInput): Promise<OctoBindingView> {
    if (
      !this.runtime.bots.list().some((bot) => bot.id === input.botId) ||
      this.closed ||
      this.isQuitting()
    ) {
      throw new Error('Choose a local Orca bot.')
    }
    const apiUrl = octoApiUrl(input.apiUrl)
    const previous = this.bindings.get(input.botId)
    const secrets = getSecretStore()
    if (!secrets.isEncryptionAvailable() || secrets.describeSealing?.().kind !== 'os-keychain') {
      throw new Error('Unlock the system keychain before connecting Octo.')
    }
    const token =
      input.token.trim() ||
      (previous?.apiUrl === apiUrl
        ? secrets.decryptString(Buffer.from(previous.sealed, 'base64'))
        : '')
    if (!/^bf_[A-Za-z0-9_-]{1,256}$/.test(token)) {
      throw new Error('Enter an Octo User Bot token beginning with bf_.')
    }
    const api = new OctoApi(apiUrl, token)
    const signal = AbortSignal.timeout(15_000)
    const principal = await api.verify(signal).catch(() => {
      throw new Error('Could not verify the Octo bot. Check the address and token.')
    })
    if (
      [...this.bindings.values()].some(
        (binding) =>
          binding.botId !== input.botId &&
          binding.robotId === principal.bot_uid &&
          binding.apiUrl === apiUrl
      )
    ) {
      throw new Error('This Octo bot is already connected on this desktop profile.')
    }
    const same =
      previous?.apiUrl === apiUrl &&
      previous.robotId === principal.bot_uid &&
      previous.spaceId === principal.space_id
    const binding: OctoBinding = {
      id: same ? previous.id : randomUUID(),
      botId: input.botId,
      apiUrl,
      robotId: principal.bot_uid,
      botName: principal.bot_name,
      spaceId: principal.space_id,
      ownerUid: principal.owner_uid,
      sealed: secrets.encryptString(token).toString('base64'),
      senders: [...new Set(input.senders)],
      groups: [...new Set(input.groups)],
      paused: same && previous.paused,
      notBefore: same ? previous.notBefore : nowSeconds()
    }
    if (
      this.closed ||
      this.isQuitting() ||
      !this.runtime.bots.list().some((bot) => bot.id === input.botId)
    ) {
      throw new Error('The Orca bot is no longer available.')
    }
    this.inbox.save(binding)
    this.bindings.set(binding.botId, binding)
    this.restart(binding.botId)
    return this.status(binding.botId)!
  }

  pause(botId: string, paused: boolean): Promise<OctoBindingView> {
    return this.mutate(botId, async () => {
      const current = this.bindings.get(botId)
      if (!current || this.closed || this.isQuitting()) {
        throw new Error('Connect an Octo bot first.')
      }
      if (current.paused !== paused) {
        const binding = { ...current, paused, notBefore: paused ? current.notBefore : nowSeconds() }
        this.inbox.save(binding)
        this.bindings.set(botId, binding)
        this.restart(botId)
      }
      return this.status(botId)!
    })
  }

  disconnect(botId: string): Promise<void> {
    return this.mutate(botId, async () => {
      if (this.closed) {
        return
      }
      this.removeBinding(botId)
      this.publish()
    })
  }

  private removeBinding(botId: string): void {
    this.inbox.remove(botId)
    this.bindings.delete(botId)
    this.stopConnection(botId)
    this.states.delete(botId)
  }

  private stopConnection(botId: string): void {
    this.connections.get(botId)?.close()
    this.connections.delete(botId)
  }

  private restart(botId: string): void {
    this.stopConnection(botId)
    this.refresh()
    this.publish()
  }

  resume(): void {
    for (const botId of this.connections.keys()) {
      this.stopConnection(botId)
    }
    this.refresh()
  }

  fence(): void {
    for (const botId of this.connections.keys()) {
      this.stopConnection(botId)
    }
  }

  close(): void {
    this.closed = true
    clearInterval(this.tick)
    this.releaseBotWatch()
    this.releaseConversationWatch?.()
    delete this.runtime.octoRepliesFilled
    this.fence()
  }

  private refresh(): void {
    if (this.closed || this.isQuitting()) {
      return
    }
    const botIds = new Set(this.runtime.bots.list().map((bot) => bot.id))
    for (const binding of this.bindings.values()) {
      if (!botIds.has(binding.botId)) {
        this.removeBinding(binding.botId)
        continue
      }
      if (binding.paused || !this.botAvailable(binding.botId)) {
        this.stopConnection(binding.botId)
        this.state(binding.botId, 'paused')
        continue
      }
      if (!this.connections.has(binding.botId)) {
        this.connect(binding)
      }
    }
    if (this.connections.size === 0 && this.releaseConversationWatch) {
      this.releaseConversationWatch()
      this.releaseConversationWatch = null
    }
  }

  private connect(binding: OctoBinding): void {
    const seam = this.runtime.getExternalConversationSeam()
    if (!seam) {
      return
    }
    let token: string
    try {
      token = getSecretStore().decryptString(Buffer.from(binding.sealed, 'base64'))
    } catch {
      this.state(binding.botId, 'needs_credentials')
      return
    }
    this.releaseConversationWatch ??= seam.watchLocal(this.host, () => undefined)
    const connection = new OctoConnection(binding, token, {
      inbox: this.inbox,
      isActive: () =>
        this.connections.get(binding.botId) === connection && this.botAvailable(binding.botId),
      onReady: () => this.wake(connection),
      onState: (state) => {
        if (this.connections.get(binding.botId) === connection) {
          this.state(binding.botId, state)
        }
      }
    })
    this.connections.set(binding.botId, connection)
    void connection.run().catch(() => {
      if (this.connections.get(binding.botId) === connection) {
        this.connections.delete(binding.botId)
        this.state(binding.botId, 'offline')
      }
    })
  }

  private wakeAll(): void {
    for (const connection of this.connections.values()) {
      this.wake(connection)
    }
  }

  private wake(connection: OctoConnection): void {
    if (!connection.canDispatch) {
      return
    }
    const { botId } = connection.binding
    const running = this.work.get(botId)
    if (running) {
      running.again = true
      return
    }
    const run = { again: false }
    this.work.set(botId, run)
    void this.delivery
      .drain(connection)
      .catch(() => undefined)
      .finally(() => {
        this.work.delete(botId)
        const current = this.connections.get(botId)
        if (run.again && current) {
          this.wake(current)
        }
      })
  }
}
