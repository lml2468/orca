// Projects turn activity, steps, workers, and failure summaries into bounded ai.reasoning-process template frames.
import type { ConnectorFailure } from '../../../shared/connectors/connector-cloud-contract'
import type { ConnectorTurnActivityStep } from '../../../shared/connectors/connector-turn-activity-contract'
import { formatOctoFailureShortSummary } from '../delivery/octo-reply-copy'
import type { OctoReasoningTemplateCapability } from '../protocol/octo-api'
import {
  clampCardRunes,
  formatOctoCardDuration,
  normalizeOctoPlainCardField
} from './octo-card-text'

export type OctoTerminalTurnState = 'completed' | 'stopped' | 'error'

export type OctoReasoningAction = {
  tool: string
  detail: string
  statusGlyph: string
  statusTone: 'Accent' | 'Good' | 'Attention'
}

export type OctoReasoningPhase = {
  thought: string
  actions: OctoReasoningAction[]
}

export type OctoReasoningFrame = {
  reasoningId: string
  state: 'reasoning' | 'answering' | OctoTerminalTurnState
  title: string
  statusLabel: string
  statusTone: 'Accent' | 'Good' | 'Warning' | 'Attention'
  timerText?: string
  traceExpanded: boolean
  traceCollapsed: boolean
  collapsedSummary: string
  progressText?: string
  phases: OctoReasoningPhase[]
  errorTitle?: string
  errorMessage?: string
}

export type OctoTurnSnapshot = {
  reasoningId: string
  startedAt: number
  now: number
  phase: 'accepted' | 'working' | 'waiting' | OctoTerminalTurnState
  activities: string[]
  steps?: ConnectorTurnActivityStep[]
  workers?: { active: number; open: number }
  failure?: ConnectorFailure
}

export function isTerminalOctoTurnPhase(
  phase: OctoTurnSnapshot['phase']
): phase is OctoTerminalTurnState {
  return phase === 'completed' || phase === 'stopped' || phase === 'error'
}

function buildReasoningPhases(
  snapshot: OctoTurnSnapshot,
  terminal: boolean,
  toolCount: number
): OctoReasoningPhase[] {
  const phases: OctoReasoningPhase[] = []
  if (snapshot.steps && snapshot.steps.length > 0) {
    phases.push({
      thought: '执行计划进度',
      actions: snapshot.steps.slice(0, 5).map((step) => ({
        tool: normalizeOctoPlainCardField(step.title, 80),
        detail:
          step.status === 'completed'
            ? '已完成'
            : step.status === 'in_progress'
              ? '进行中…'
              : '待执行',
        statusGlyph: '●',
        statusTone: step.status === 'completed' ? 'Good' : 'Accent'
      }))
    })
  }
  if (snapshot.activities.length > 0) {
    const recent = snapshot.activities.slice(-5)
    phases.push({
      thought: `工具与分析轨迹（共 ${toolCount} 步）`,
      actions: recent.map((line, index) => {
        const isLatest = !terminal && index === recent.length - 1
        return {
          tool: normalizeOctoPlainCardField(line, 80),
          detail: isLatest ? '执行中…' : '已执行',
          statusGlyph: '●',
          statusTone: isLatest ? 'Accent' : 'Good'
        }
      })
    })
  }
  if (snapshot.workers && snapshot.workers.open > 0) {
    phases.push({
      thought: '协同子任务状态',
      actions: [
        {
          tool: '子任务编排',
          detail: normalizeOctoPlainCardField(
            `运行中 ${snapshot.workers.active} · 待完成 ${snapshot.workers.open}`,
            120
          ),
          statusGlyph: '●',
          statusTone: snapshot.workers.active > 0 ? 'Accent' : 'Good'
        }
      ]
    })
  }
  if (phases.length === 0) {
    const detail =
      snapshot.phase === 'completed'
        ? '已完成'
        : snapshot.phase === 'stopped'
          ? '已停止'
          : snapshot.phase === 'error'
            ? '执行失败'
            : snapshot.phase === 'waiting'
              ? '等待确认'
              : '思考中'
    phases.push({
      thought: terminal ? '本轮执行已结束' : '正在分析请求并准备回复',
      actions: [
        {
          tool: '任务状态',
          detail,
          statusGlyph: snapshot.phase === 'error' ? '!' : '●',
          statusTone:
            snapshot.phase === 'completed'
              ? 'Good'
              : snapshot.phase === 'error'
                ? 'Attention'
                : 'Accent'
        }
      ]
    })
  }
  // octo-server's ai.reasoning-process@0.4.1 validator rejects payloads with >3 phases or >8 total actions (HTTP 400).
  const trimmed = phases.slice(-3)
  let actionBudget = 8
  for (let i = trimmed.length - 1; i >= 0; i--) {
    const phase = trimmed[i]!
    const cap = Math.max(1, actionBudget - i)
    if (phase.actions.length > cap) {
      phase.actions = phase.actions.slice(-cap)
    }
    actionBudget -= phase.actions.length
  }
  return trimmed
}

export function buildOctoReasoningFrame(
  snapshot: OctoTurnSnapshot,
  template: Pick<OctoReasoningTemplateCapability, 'ref' | 'maxPayloadBytes'>
): OctoReasoningFrame | null {
  const elapsedMs = Math.max(0, snapshot.now - snapshot.startedAt)
  const elapsed = elapsedMs >= 500 ? formatOctoCardDuration(elapsedMs) : ''
  const toolCount = snapshot.activities.length
  const counts = toolCount > 0 ? `步骤 ${toolCount}` : '处理中'
  const summaryBase = [elapsed, counts].filter(Boolean).join(' · ')
  const terminal = isTerminalOctoTurnPhase(snapshot.phase)
  const trimmedPhases = buildReasoningPhases(snapshot, terminal, toolCount)

  let state: OctoReasoningFrame['state'] = 'reasoning'
  let statusLabel = '思考中'
  let statusTone: OctoReasoningFrame['statusTone'] = 'Accent'
  let traceExpanded = snapshot.phase !== 'accepted'
  let traceCollapsed = !traceExpanded
  const title =
    snapshot.phase === 'accepted'
      ? '思考中'
      : normalizeOctoPlainCardField(`推理与工具调用 · ${counts}`, 64)
  let collapsedSummary = normalizeOctoPlainCardField(summaryBase || '正在处理请求', 160)
  let progressText: string | undefined

  if (snapshot.phase === 'waiting') {
    statusLabel = '等待确认'
    progressText = normalizeOctoPlainCardField(
      `等待你的确认或输入${elapsed ? ` · 已耗时 ${elapsed}` : ''}`,
      160
    )
  } else if (!terminal) {
    const latest = snapshot.activities.at(-1)
    statusLabel = latest ? '调用工具中' : '思考中'
    progressText = normalizeOctoPlainCardField(
      `${latest || '正在处理请求'}${elapsed ? ` · 已耗时 ${elapsed}` : ''}`,
      160
    )
  } else if (snapshot.phase === 'completed') {
    state = 'completed'
    statusLabel = '已完成'
    statusTone = 'Good'
    traceExpanded = false
    traceCollapsed = true
    collapsedSummary = normalizeOctoPlainCardField(`${summaryBase} · 已完成`, 160)
  } else if (snapshot.phase === 'stopped') {
    state = 'stopped'
    statusLabel = '已停止'
    statusTone = 'Warning'
    traceExpanded = false
    traceCollapsed = true
    collapsedSummary = normalizeOctoPlainCardField(`${summaryBase} · 已停止`, 160)
  } else {
    state = 'error'
    statusLabel = '执行失败'
    statusTone = 'Attention'
    traceExpanded = false
    traceCollapsed = true
    collapsedSummary = normalizeOctoPlainCardField(`${summaryBase} · 执行失败`, 160)
  }

  const frame: OctoReasoningFrame = {
    reasoningId: clampCardRunes(snapshot.reasoningId, 128),
    state,
    title,
    statusLabel: clampCardRunes(statusLabel, 32),
    statusTone,
    ...(elapsed ? { timerText: clampCardRunes(elapsed, 128) } : {}),
    traceExpanded,
    traceCollapsed,
    collapsedSummary,
    ...(progressText ? { progressText } : {}),
    phases: trimmedPhases,
    ...(state === 'error'
      ? {
          errorTitle: '执行失败',
          errorMessage: normalizeOctoPlainCardField(
            formatOctoFailureShortSummary(snapshot.failure),
            120
          )
        }
      : {})
  }

  const byteBudget = Math.max(2048, template.maxPayloadBytes - 128)
  const fits = (): boolean =>
    Buffer.byteLength(
      JSON.stringify({ type: 17, template_ref: template.ref, state: frame.state, data: frame }),
      'utf8'
    ) <= byteBudget

  if (fits()) {
    return frame
  }
  for (const phase of frame.phases) {
    phase.thought = '—'
    for (const action of phase.actions) {
      action.detail = clampCardRunes(action.detail, 32)
      action.tool = clampCardRunes(action.tool, 32)
    }
    if (fits()) {
      return frame
    }
  }
  return null
}

export function buildCompactOctoTerminalFrame(
  reasoningId: string,
  state: OctoTerminalTurnState,
  failure?: ConnectorFailure
): OctoReasoningFrame {
  const statusLabel = state === 'completed' ? '已完成' : state === 'stopped' ? '已停止' : '执行失败'
  const statusTone = state === 'completed' ? 'Good' : state === 'stopped' ? 'Warning' : 'Attention'
  return {
    reasoningId: clampCardRunes(reasoningId, 128),
    state,
    title: '执行结果',
    statusLabel,
    statusTone,
    traceExpanded: false,
    traceCollapsed: true,
    collapsedSummary: `${statusLabel} · 请查看会话回复详情`,
    phases: [
      {
        thought: '执行已结束',
        actions: [{ tool: '任务状态', detail: statusLabel, statusGlyph: '●', statusTone: 'Accent' }]
      }
    ],
    ...(state === 'error'
      ? {
          errorTitle: '执行失败',
          errorMessage: normalizeOctoPlainCardField(formatOctoFailureShortSummary(failure), 120)
        }
      : {})
  }
}
