import type { AgentSessionUsageLimit } from '../../../shared/agent-session/failures/agent-session-usage-limit'

/** Hook denial completes the turn rather than recording a user Stop. */
export type AcpHookBlock = { reason?: string }

/** Typed cause carried alongside a provider-worded failure row that keeps its own `text` and `providerFrame`. */
export type AcpProviderFailureCause =
  | 'notSignedIn'
  | 'providerUnavailable'
  | 'modelUnavailable'
  | 'contextFull'
  | 'providerSafetyStopped'

export type AcpTurnEnding = {
  stopReason: string
  at: number
  durationMs?: number
  failureDetail?: string
  /** The agent's own failure line, verbatim, kept under Details when `failureDetail` is a shorter
   *  sentence drawn from it. */
  failureFrame?: string
  notSignedIn?: boolean
  /** The agent had no model for the prompt; why (selection or sign-in) is unknown. */
  modelNotSelected?: boolean
  usageLimit?: AgentSessionUsageLimit
  /** Structured error data shows the model provider failed; runtime only. */
  providerFailure?: boolean
  /** Exact 403 PERMISSION_DENIED on aiplatform.endpoints.predict, marked before frame truncation. */
  predictionPermissionDenied?: true
  failureCause?: AcpProviderFailureCause
  hookBlock?: AcpHookBlock
  /** Orca asked the agent to stop this prompt, whatever reason it then gave, and why. */
  cancel?: AcpPromptCancel
  /** The concurrent steer opening synchronously after this turn yields, keeping live tasks in the dock. */
  nextTurn?: string
}

/** Why Orca cancelled a prompt: a Stop, to take a newer message, or a session close. */
export type AcpPromptCancel = 'stop' | 'steer' | 'close'
