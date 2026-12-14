// Drives one turn's ai.reasoning-process progress card with 800ms throttling and SQLite-backed monotonic card_seq recovery.
import { setTimeout as delay } from 'node:timers/promises'
import type { ConnectorFailure } from '../../../shared/connectors/connector-cloud-contract'
import type { ConnectorTurnActivityStep } from '../../../shared/connectors/connector-turn-activity-contract'
import { octoReplyEffect, postOctoEffectWithReceipt } from '../delivery/octo-reply-effects'
import type { OctoInbox } from '../inbox/octo-inbox-ops'
import { OctoHttpError } from '../protocol/octo-api'
import type { OctoConnection } from '../protocol/octo-connection'
import {
  buildCompactOctoTerminalFrame,
  buildOctoReasoningFrame,
  isTerminalOctoTurnPhase,
  type OctoTerminalTurnState,
  type OctoTurnSnapshot
} from './octo-reasoning-frame'
import { startOctoTurnTypingLoop } from './octo-turn-typing'

const PROGRESS_THROTTLE_MS = 800
const CARD_BINDING_TTL_SEC = 24 * 60 * 60
// ConversationEvents numbers live turns by epoch ms; smaller numbers are synthetic test ordinals.
const EPOCH_MS_TURN_ID_FLOOR = 1_000_000_000_000

export class OctoReasoningTurnSession {
  private messageId: string | undefined
  private seq = 0
  private restored = false
  private pending: OctoTurnSnapshot | null = null
  private sending: Promise<void> | null = null
  private terminalQueued = false
  private throttleTimer: NodeJS.Timeout | null = null
  private lastSentAt = 0
  readonly stopTyping: () => void
  private readonly activities: string[] = []
  private steps: ConnectorTurnActivityStep[] | undefined
  private workers: { active: number; open: number } | undefined
  readonly startedAt: number
  readonly reasoningId: string

  constructor(
    private readonly connection: OctoConnection,
    private readonly inbox: OctoInbox,
    private readonly publish: () => void,
    readonly externalId: string,
    readonly paneKey: string,
    readonly turnId: number,
    readonly channelType: 1 | 2 | 5,
    readonly channelId: string,
    private readonly allowedUids: () => string[],
    isCurrent: () => boolean
  ) {
    this.startedAt = turnId > EPOCH_MS_TURN_ID_FLOOR ? turnId : Date.now()
    this.reasoningId = octoReplyEffect(externalId, `turn:${turnId}`).slice(0, 32)
    this.stopTyping = startOctoTurnTypingLoop(connection, channelType, channelId, isCurrent)
    this.enqueue('accepted')
  }

  /** Awaits any in-flight snapshot flush (used by deterministic state-machine tests). */
  async flush(): Promise<void> {
    while (this.sending || this.pending) {
      await (this.sending ?? this.drain())
    }
  }

  onActivity(text?: string, steps?: ConnectorTurnActivityStep[]): void {
    if (this.terminalQueued) {
      return
    }
    if (text && this.activities.at(-1) !== text) {
      this.activities.push(text)
    }
    if (steps) {
      this.steps = steps
    }
    this.enqueue('working')
  }

  onWorkers(active: number, open: number): void {
    if (!this.terminalQueued) {
      this.workers = { active, open }
      this.enqueue('working')
    }
  }

  onPromptWaiting(): void {
    this.stopTyping()
    if (!this.terminalQueued) {
      this.enqueue('waiting')
    }
  }

  onPromptCleared(): void {
    if (!this.terminalQueued) {
      this.enqueue('working')
    }
  }

  finish(phase: OctoTerminalTurnState, failure?: ConnectorFailure): void {
    this.stopTyping()
    if (!this.terminalQueued) {
      this.enqueue(phase, failure)
    }
  }

  dispose(): void {
    this.stopTyping()
    this.terminalQueued = true
    this.pending = null
    if (this.throttleTimer) {
      clearTimeout(this.throttleTimer)
      this.throttleTimer = null
    }
  }

  private enqueue(phase: OctoTurnSnapshot['phase'], failure?: ConnectorFailure): void {
    if (this.terminalQueued) {
      return
    }
    if (isTerminalOctoTurnPhase(phase)) {
      this.terminalQueued = true
      if (this.throttleTimer) {
        clearTimeout(this.throttleTimer)
        this.throttleTimer = null
      }
    }
    this.pending = {
      reasoningId: this.reasoningId,
      startedAt: this.startedAt,
      now: Date.now(),
      phase,
      activities: [...this.activities],
      ...(this.steps ? { steps: this.steps } : {}),
      ...(this.workers ? { workers: this.workers } : {}),
      ...(failure ? { failure } : {})
    }
    this.schedule()
  }

  private schedule(): void {
    if (this.sending || this.throttleTimer || !this.pending) {
      return
    }
    if (this.terminalQueued || this.seq === 0) {
      void this.drain()
      return
    }
    const wait = Math.max(0, this.lastSentAt + PROGRESS_THROTTLE_MS - Date.now())
    if (wait === 0) {
      void this.drain()
      return
    }
    this.throttleTimer = setTimeout(() => {
      this.throttleTimer = null
      void this.drain()
    }, wait)
    this.throttleTimer.unref()
  }

  private async drain(): Promise<void> {
    if (this.sending || !this.pending) {
      return
    }
    const snapshot = this.pending
    this.pending = null
    this.lastSentAt = Date.now()
    const current = this.sendSnapshot(snapshot).catch(() => undefined)
    this.sending = current
    try {
      await current
    } finally {
      this.sending = null
      if (this.pending) {
        this.schedule()
      }
    }
  }

  private async restoreExistingBinding(): Promise<void> {
    if (this.restored) {
      return
    }
    this.restored = true
    const existing = await this.inbox.findCardBindingsByTarget(
      this.connection.binding.id,
      'reasoning',
      String(this.turnId)
    )
    const row = existing.find((entry) => entry.externalId === this.externalId)
    if (row) {
      this.messageId = row.cardMessageId
      this.seq = Math.max(this.seq, row.cardSeq)
      this.stopTyping()
    }
  }

  private async sendSnapshot(snapshot: OctoTurnSnapshot): Promise<void> {
    if (!this.connection.canDispatch) {
      return
    }
    await this.restoreExistingBinding()
    const terminalPhase = isTerminalOctoTurnPhase(snapshot.phase) ? snapshot.phase : null
    if (terminalPhase && !this.messageId) {
      return
    }
    const capabilities = await this.connection.api.cardCapabilities(this.connection.signal)
    const template = capabilities.reasoningTemplate
    if (!template || (!terminalPhase && this.terminalQueued)) {
      return
    }
    let frame = buildOctoReasoningFrame(snapshot, template)
    if (!frame && terminalPhase) {
      frame = buildCompactOctoTerminalFrame(snapshot.reasoningId, terminalPhase, snapshot.failure)
    }
    if (!frame) {
      return
    }
    if (!this.messageId) {
      await this.openCard(template, frame)
      return
    }
    const attempts = terminalPhase ? 3 : 1
    let currentFrame = frame
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const nextSeq = ++this.seq
      await this.inbox.updateCardBindingSeq(this.connection.binding.id, this.messageId, nextSeq)
      try {
        await this.connection.api.editTemplateCard(
          {
            channelType: this.channelType,
            channelId: this.channelId,
            messageId: this.messageId,
            templateRef: template.ref,
            state: currentFrame.state,
            data: currentFrame,
            cardSeq: nextSeq,
            transient: !terminalPhase
          },
          this.connection.signal
        )
        if (terminalPhase && (terminalPhase !== 'error' || !template.hasRetryAction)) {
          await this.inbox.deleteCardBinding(this.connection.binding.id, this.messageId)
        }
        return
      } catch (error) {
        if (
          terminalPhase &&
          error instanceof OctoHttpError &&
          error.status === 400 &&
          attempt < attempts
        ) {
          currentFrame = buildCompactOctoTerminalFrame(
            snapshot.reasoningId,
            terminalPhase,
            snapshot.failure
          )
          continue
        }
        if (!terminalPhase || attempt === attempts) {
          return
        }
        await delay(300 * attempt, undefined, { signal: this.connection.signal }).catch(
          () => undefined
        )
      }
    }
  }

  private async openCard(
    template: NonNullable<
      Awaited<ReturnType<OctoConnection['api']['cardCapabilities']>>['reasoningTemplate']
    >,
    frame: NonNullable<ReturnType<typeof buildOctoReasoningFrame>>
  ): Promise<void> {
    const allowedUids = this.allowedUids()
    const effect = octoReplyEffect(this.externalId, `reasoning:${this.turnId}`)
    const sent = await postOctoEffectWithReceipt(
      this.connection,
      this.inbox,
      { type: this.channelType, id: this.channelId },
      effect,
      () => ({ type: 17, template_ref: template.ref, state: frame.state, data: frame }),
      this.publish
    )
    if (sent.result !== 'sent' || !sent.messageId) {
      return
    }
    this.messageId = sent.messageId
    this.seq = Math.max(1, this.seq)
    this.stopTyping()
    // Persist every opened reasoning card so reconnects recover monotonic card_seq without regression.
    await this.inbox.saveCardBinding({
      binding: this.connection.binding.id,
      cardMessageId: sent.messageId,
      externalId: this.externalId,
      channelType: this.channelType,
      channelId: this.channelId,
      kind: 'reasoning',
      targetId: String(this.turnId),
      allowedUids,
      metaJson: JSON.stringify({ turnId: this.turnId, paneKey: this.paneKey }),
      cardSeq: this.seq,
      expiresAt: Math.floor(Date.now() / 1000) + CARD_BINDING_TTL_SEC
    })
  }
}
