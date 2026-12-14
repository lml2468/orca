// Top-level lifecycle coordinator wiring Octo bot connections, durable inbox delivery, and interactive cards.
import type {
  OctoBindingInput,
  OctoBindingView,
  OctoMemberChange
} from '../../shared/bots/octo-connector'
import { ORCA_CLOUD_TEAM_POLICY_FLAGS } from '../../shared/orca-profiles/orca-cloud-team-policy'
import { getSecretStore } from '../../shared/secure-storage/secret-store'
import { runtimeConversationHost } from '../external-conversations/external-conversation-runtime-host'
import { onStructuredAgentSessionHostChanged } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { onTeamFeatureBlockChanged } from '../orca-profiles/cloud-auth/active-team-capabilities'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { OctoCardActionRouter } from './cards/octo-card-actions'
import { subscribeOctoPresentation } from './cards/octo-conversation-presentation'
import { drainOctoDelivery } from './delivery/octo-delivery-retries'
import { OctoOrcaDelivery } from './delivery/octo-orca-delivery'
import type { OctoBinding, OctoInbox } from './inbox/octo-inbox-ops'
import { verifyOctoBinding, updateOctoMembers } from './octo-binding'
import { OctoConnection, type OctoConnectionState } from './protocol/octo-connection'

const nowSeconds = () => Math.floor(Date.now() / 1000)

export class DesktopOctoConnector {
  private readonly host
  private readonly delivery: OctoOrcaDelivery
  private readonly cardActions: OctoCardActionRouter
  private readonly bindings = new Map<string, OctoBinding>()
  private readonly connections = new Map<string, OctoConnection>()
  private readonly refreshSnapshots = new Map<OctoConnection, () => void>()
  private readonly states = new Map<string, OctoConnectionState>()
  private readonly work = new Map<string, { again: boolean }>()
  private readonly updates = new Map<string, Promise<unknown>>()
  private readonly releaseWatches: (() => void)[]
  private closed = false

  constructor(
    private readonly runtime: OrcaRuntimeService,
    private readonly inbox: OctoInbox,
    bindings: OctoBinding[],
    private readonly isQuitting: () => boolean
  ) {
    this.host = runtimeConversationHost(runtime)
    this.delivery = new OctoOrcaDelivery(
      runtime,
      this.host,
      this.inbox,
      () => this.publish(),
      (connection) => this.wake(connection)
    )
    this.cardActions = new OctoCardActionRouter(
      this.host,
      () => this.runtime.getExternalConversationSeam(),
      this.inbox
    )
    for (const binding of bindings) {
      this.bindings.set(binding.botId, binding)
    }
    const refresh = () => this.refresh()
    const settings = runtime.requireStore().onSettingsChanged?.((updates) => {
      if ('botsEnabled' in updates) {
        refresh()
      }
    })
    this.releaseWatches = [
      ...(settings ? [settings] : []),
      runtime.onBotsWritten(refresh),
      onTeamFeatureBlockChanged(ORCA_CLOUD_TEAM_POLICY_FLAGS.bots, refresh),
      onStructuredAgentSessionHostChanged(() => {
        for (const refresh of this.refreshSnapshots.values()) {
          refresh()
        }
        this.wakeAll()
      })
    ]
    runtime.octoRepliesFilled = () => this.wakeAll()
    this.refresh()
  }

  private botAvailable(id: string): boolean {
    return !this.closed && !this.isQuitting() && this.host.bots?.refusal(id) === null
  }

  private publish() {
    this.runtime.notifyBotsChanged({ kinds: ['settings'] })
  }

  private state(botId: string, status: OctoConnectionState) {
    if (this.states.get(botId) !== status) {
      this.states.set(botId, status)
      this.publish()
    }
  }

  async status(botId: string): Promise<OctoBindingView | null> {
    const binding = this.bindings.get(botId)
    if (!binding) {
      return null
    }
    const { id, botId: _botId, notBefore: _notBefore, sealed: _sealed, ...view } = binding
    return {
      ...view,
      connection: binding.paused ? 'paused' : (this.states.get(botId) ?? 'offline'),
      ...(await this.inbox.uncertain(id))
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
    const hasBot = () => this.runtime.bots.list().some((bot) => bot.id === input.botId)
    if (!hasBot() || this.closed || this.isQuitting()) {
      throw new Error('Choose a local Orca bot.')
    }
    const binding = await verifyOctoBinding(input, this.bindings)
    if (this.closed || this.isQuitting() || !hasBot()) {
      throw new Error('The Orca bot is no longer available.')
    }
    await this.inbox.save(binding)
    this.bindings.set(binding.botId, binding)
    this.restart(binding.botId)
    return (await this.status(binding.botId))!
  }

  changeMembers(input: OctoMemberChange): Promise<OctoBindingView> {
    const { botId } = input
    return this.mutate(botId, async () => {
      if (this.closed || this.isQuitting()) {
        throw new Error('The Orca bot is no longer available.')
      }
      const binding = updateOctoMembers(this.bindings.get(botId), input)
      await this.inbox.save(binding)
      this.bindings.set(botId, binding)
      this.restart(botId)
      return (await this.status(botId))!
    })
  }

  pause(botId: string, paused: boolean): Promise<OctoBindingView> {
    return this.mutate(botId, async () => {
      const current = this.bindings.get(botId)
      if (!current || this.closed || this.isQuitting()) {
        throw new Error('Connect an Octo bot first.')
      }
      if (current.paused !== paused) {
        const binding = { ...current, paused, notBefore: paused ? current.notBefore : nowSeconds() }
        await this.inbox.save(binding)
        this.bindings.set(botId, binding)
        this.restart(botId)
      }
      return (await this.status(botId))!
    })
  }

  disconnect(botId: string): Promise<void> {
    return this.mutate(botId, async () => {
      if (this.closed) {
        return
      }
      await this.inbox.remove(botId)
      this.stopConnection(botId)
      this.bindings.delete(botId)
      this.states.delete(botId)
      this.publish()
    })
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
    this.fence()
    this.refresh()
  }

  fence(): void {
    for (const botId of this.connections.keys()) {
      this.stopConnection(botId)
    }
  }

  close(): void {
    this.closed = true
    this.releaseWatches.forEach((release) => release())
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
        this.stopConnection(binding.botId)
        if (!this.updates.has(binding.botId)) {
          void this.disconnect(binding.botId).catch(() => undefined)
        }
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
    const connection = new OctoConnection(binding, token, {
      inbox: this.inbox,
      isActive: () =>
        this.connections.get(binding.botId) === connection && this.botAvailable(binding.botId),
      onReady: () => this.wake(connection),
      onState: (next) => {
        if (this.connections.get(binding.botId) === connection) {
          this.state(binding.botId, next)
          if (next === 'connected') {
            this.refreshSnapshots.get(connection)?.()
          }
        }
      },
      onCardAction: (conn, action) => this.cardActions.handle(conn, action)
    })
    const watch = subscribeOctoPresentation({
      connection,
      host: this.host,
      seam,
      inbox: this.inbox,
      publish: () => this.publish()
    })
    this.refreshSnapshots.set(connection, watch.refresh)
    this.connections.set(binding.botId, connection)
    void connection
      .run()
      .catch(() => {
        if (this.connections.get(binding.botId) === connection) {
          this.connections.delete(binding.botId)
          this.state(binding.botId, 'offline')
        }
      })
      .finally(() => {
        connection.close()
        this.refreshSnapshots.delete(connection)
        watch.dispose()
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
    void drainOctoDelivery(this.delivery, connection).finally(() => {
      this.work.delete(botId)
      const current = this.connections.get(botId)
      if (run.again && current) {
        this.wake(current)
      }
    })
  }
}
