import { randomUUID } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { runKeyedSerializedOperation } from '../../shared/concurrency/keyed-serialized-operations'
import { isDefinitiveAbsence } from '../../shared/errors/definitive-filesystem-absence'
import { getSecretStore, type SecretStore } from '../../shared/secure-storage/secret-store'
import type { GitLabBotRequest, GitLabBotView } from '../../shared/bots/gitlab-connector'
import { errorText, GitLabError, instanceUrl } from './api'
import { bindingFile, writeGitLabBinding } from './registry'
import { bindingSchema, existingWriterId, type Binding, type GitLabTask } from './state'
import { scan } from './scan'
import { gitLabReader } from './reader'
import { applyGitLabTask, createGitLabTask } from './task-channel'

export type GitLabHostDeps = {
  directory: string
  enabled: (botId: string) => boolean
  run: (
    task: GitLabTask,
    checkpoint: (update: GitLabTask) => void | Promise<void>,
    signal: AbortSignal
  ) => Promise<void>
  secretStore?: SecretStore
  request?: typeof fetch
}

function view(c: Binding, running: boolean): GitLabBotView {
  const { id, baseUrl, project, username, settings, paused, cursor, history, error } = c
  return {
    id,
    baseUrl,
    project,
    username,
    settings,
    paused,
    lastSync: cursor,
    history,
    error: error ?? c.queue.find((j) => j.failure)?.failure ?? null,
    running,
    queued: c.queue.length
  }
}

export class GitLabHost {
  private readonly running = new Map<string, AbortController>()
  private readonly saving = new Map<string, AbortController>()
  private readonly bindingChanges = new Map<string, Promise<void>>()
  private readonly failures = new Map<string, string>()
  private stopped = false
  constructor(private readonly deps: GitLabHostDeps) {}
  private file(botId: string) {
    return bindingFile(this.deps.directory, botId)
  }
  private secrets() {
    const store = this.deps.secretStore ?? getSecretStore()
    if (!store.isEncryptionAvailable() || (store.describeSealing?.().kind ?? 'none') === 'none') {
      throw new GitLabError('Encrypted storage is unavailable on this host.')
    }
    return store
  }
  private async load(botId: string): Promise<Binding | null> {
    const bytes = await readFile(this.file(botId)).catch((error: unknown) => {
      if (isDefinitiveAbsence(error)) {
        return null
      }
      throw new GitLabError(
        'The host could not read its encrypted GitLab connection. Check the keychain.'
      )
    })
    if (bytes === null) {
      return null
    }
    try {
      const text = this.secrets().decryptString(bytes)
      const data = bindingSchema.parse(JSON.parse(text))
      if (data.botId !== botId) {
        throw new Error('Invalid GitLab binding.')
      }
      return data
    } catch {
      throw new GitLabError(
        'The host could not read its encrypted GitLab connection. Check the keychain.'
      )
    }
  }
  private async save(c: Binding) {
    const blob = this.secrets().encryptString(JSON.stringify(c))
    await writeGitLabBinding(this.file(c.botId), blob)
    this.failures.delete(c.botId)
  }
  private api(base: string, token: string, signal: AbortSignal) {
    return gitLabReader(base, token, signal, this.deps.request)
  }
  cancel(botId: string) {
    this.running.get(botId)?.abort()
    this.saving.get(botId)?.abort()
    this.failures.delete(botId)
  }
  async forget(botId: string) {
    this.cancel(botId)
    await runKeyedSerializedOperation(this.bindingChanges, botId, () =>
      rm(this.file(botId), { force: true })
    )
  }
  stop() {
    this.stopped = true
    for (const abort of [...this.running.values(), ...this.saving.values()]) {
      abort.abort()
    }
  }
  async command(input: GitLabBotRequest): Promise<GitLabBotView | null> {
    if (input.action === 'state' || input.action === 'sync') {
      return this.applyCommand(input)
    }
    return runKeyedSerializedOperation(this.bindingChanges, input.botId, () =>
      this.applyCommand(input)
    )
  }

  private async applyCommand(input: GitLabBotRequest): Promise<GitLabBotView | null> {
    const { botId, action } = input
    const c = await this.load(botId)
    if (action === 'state') {
      if (!c) {
        return null
      }
      const result = view(c, this.running.has(botId))
      result.error = this.failures.get(botId) ?? result.error
      return result
    }
    if (this.stopped || this.saving.has(botId) || (c?.id ?? null) !== input.expectedId) {
      throw new GitLabError('Connection changed. Reopen the settings.')
    }
    if (action === 'sync') {
      if (!c || c.paused || !this.deps.enabled(botId)) {
        throw new GitLabError('Resume the bot and the connector to sync.')
      }
      void this.tick(botId, true)
      return view(c, this.running.has(botId))
    }
    this.cancel(botId)
    if (action === 'disconnect') {
      await rm(this.file(botId), { force: true })
      return null
    }
    if (action === 'save') {
      const control = new AbortController()
      this.saving.set(botId, control)
      try {
        const base = instanceUrl(input.baseUrl)
        const token =
          input.token || (c?.baseUrl === base && c.project === input.project ? c.token : '')
        const api = this.api(
          base,
          token,
          AbortSignal.any([AbortSignal.timeout(45000), control.signal])
        )
        const scope = await api.verify(input.project)
        if (
          c &&
          (c.baseUrl !== base || scope.projectId !== c.projectId || scope.project !== c.project)
        ) {
          throw new GitLabError('Disconnect before switching project or bot identity.')
        }
        if (input.settings.labels.length) {
          const allowed = await api.labels(scope.projectId)
          if (input.settings.labels.some((l) => l.includes('::') || !allowed.includes(l))) {
            throw new GitLabError('Choose existing, non-scoped project labels.')
          }
        }
        if (this.stopped || control.signal.aborted) {
          throw new GitLabError('Host stopped.')
        }
        const next: Binding = {
          ...scope,
          botId,
          id: randomUUID(),
          token,
          settings: input.settings,
          paused: c?.paused ?? false,
          since: c?.since ?? Date.now(),
          cursor: c?.cursor ?? null,
          lastFull: 0,
          history: c?.history ?? [],
          backoff: 0,
          error: null,
          reviews: c?.reviews ?? {},
          triaged: c?.triaged ?? {},
          issues: c?.issues ?? {},
          writerId: c ? existingWriterId(c) : undefined,
          queue: c?.queue ?? []
        }
        if (c && JSON.stringify(c.settings) !== JSON.stringify(next.settings)) {
          if (c.queue.some((j) => j.prepared?.posting || j.prepared?.draftStarted)) {
            throw new GitLabError(
              'Verify the pending GitLab comment or review before changing rules.'
            )
          }
          // A switch out of preview never publishes previously generated results.
          next.queue = []
          next.since = Date.now()
          next.cursor = null
          if (!c.settings.publish && next.settings.publish) {
            for (const issue of Object.values(next.issues)) {
              issue.waiting = false
            }
          }
        }
        await this.save(next)
        return view(next, false)
      } finally {
        this.saving.delete(botId)
      }
    }
    if (!c) {
      throw new GitLabError('Connect a GitLab project first.')
    }
    c.paused = action === 'pause'
    c.id = randomUUID()
    await this.save(c)
    return view(c, false)
  }

  async tick(botId: string, manual = false) {
    if (
      this.stopped ||
      this.running.has(botId) ||
      this.bindingChanges.has(botId) ||
      !this.deps.enabled(botId)
    ) {
      return
    }
    const control = new AbortController()
    this.running.set(botId, control)
    try {
      const c = await this.load(botId)
      if (!c || c.paused || c.backoff > Date.now()) {
        return
      }
      if (manual) {
        for (const job of c.queue) {
          job.retryAt = 0
          job.attempts = 0
        }
      }
      const current = () => {
        if (this.stopped || control.signal.aborted || !this.deps.enabled(botId)) {
          throw new GitLabError('GitLab automation stopped.')
        }
      }
      const persist = (apply?: () => void) =>
        runKeyedSerializedOperation(this.bindingChanges, botId, async () => {
          current()
          apply?.()
          await this.save(c)
        })
      const ctx = {
        api: this.api(c.baseUrl, c.token, control.signal),
        current,
        save: persist
      }
      try {
        await scan(c, ctx, Date.now())
        for (let count = 0; count < 4 && c.backoff <= Date.now(); count++) {
          const job = c.queue.find((entry) => entry.retryAt <= Date.now())
          if (!job) {
            break
          }
          await this.deps.run(
            createGitLabTask(c, job),
            (update) => persist(() => applyGitLabTask(c, job, update)),
            control.signal
          )
        }
      } catch (error) {
        current()
        c.error = errorText(error)
        if (error instanceof GitLabError && error.retryAfter) {
          c.backoff = Date.now() + error.retryAfter
        }
        await persist()
      }
    } catch (error) {
      if (!control.signal.aborted) {
        this.failures.set(botId, errorText(error))
      }
    } finally {
      this.running.delete(botId)
    }
  }
}
