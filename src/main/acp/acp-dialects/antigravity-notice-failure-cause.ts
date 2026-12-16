// Classifies Antigravity/Google executor notices into typed ACP failure causes while keeping verbatim row text.
import {
  ANTIGRAVITY_VERIFICATION_REQUIRED,
  isAntigravityVerificationNotice
} from '../../../shared/agent-accounts/antigravity/antigravity-account-verification'
import type { AcpProviderFailureCause } from './acp-dialect'
import {
  antigravityExecutorErrorWords,
  isAntigravityMissingPlanModelError,
  isAntigravityPredictionPermissionDeniedText,
  isAntigravityUnknownPlaceholderModelError
} from './antigravity-executor-error'
import { antigravityQuotaFailure } from './antigravity-quota-notice'

const NETWORK_ISSUE_NOTICE =
  '\u26a0 There was a network issue connecting to the server, please try again.'
const SERVICE_UNAVAILABLE_SIGNAL =
  /\b(?:UNAVAILABLE|DEADLINE_EXCEEDED|INTERNAL)\b|\b(?:Error|code|status) 5\d{2}\b|Google returned error 5\d{2}/
const AUTH_REJECTED_SIGNAL =
  /\b(?:UNAUTHENTICATED|API_KEY_[A-Z_]+)\b|API key not valid|Google rejected the API key|failed to find default credentials|\b(?:Error|code|status) 401\b/
const UNKNOWN_MODEL_ID_NOTICE = /(?:^|:\s*)Unknown model ID:\s*\S+/
const CONTEXT_FULL_SIGNAL =
  /\b(?:maximum context length|context length exceeded|token limit exceeded|prompt is too long)\b/i
const SAFETY_BLOCKED_SIGNAL = /\b(?:SAFETY|PROHIBITED_CONTENT|BLOCKLIST|RECITATION)\b/

export function antigravityNoticeFailureCause(notice: string): AcpProviderFailureCause | undefined {
  const trimmed = notice.trim()
  if (!trimmed) {
    return undefined
  }
  if (isAntigravityVerificationNotice(trimmed) || AUTH_REJECTED_SIGNAL.test(trimmed)) {
    return 'notSignedIn'
  }
  if (trimmed === NETWORK_ISSUE_NOTICE || SERVICE_UNAVAILABLE_SIGNAL.test(trimmed)) {
    return 'providerUnavailable'
  }
  if (
    isAntigravityUnknownPlaceholderModelError(trimmed) ||
    isAntigravityMissingPlanModelError(trimmed) ||
    UNKNOWN_MODEL_ID_NOTICE.test(trimmed)
  ) {
    return 'modelUnavailable'
  }
  if (CONTEXT_FULL_SIGNAL.test(trimmed)) {
    return 'contextFull'
  }
  if (SAFETY_BLOCKED_SIGNAL.test(trimmed)) {
    return 'providerSafetyStopped'
  }
  return undefined
}

// Google's sentence for an API error; a quota notice is a usage limit, reset read as observed.
export function antigravityNoticeFailure(notice: string, at: number) {
  if (isAntigravityVerificationNotice(notice)) {
    return {
      failureDetail: ANTIGRAVITY_VERIFICATION_REQUIRED,
      failureCause: 'notSignedIn' as const
    }
  }
  const words = antigravityExecutorErrorWords(notice)
  const quota = antigravityQuotaFailure(notice, at)
  if (quota) {
    return { ...(words ?? { failureDetail: notice.replace(/^\u26a0\s*/, '') }), ...quota }
  }
  const failureCause = antigravityNoticeFailureCause(notice)
  if (isAntigravityPredictionPermissionDeniedText(notice)) {
    return {
      ...(words ?? { failureDetail: notice.replace(/^\u26a0\s*/, ''), failureFrame: notice }),
      ...(failureCause && { failureCause }),
      predictionPermissionDenied: true as const
    }
  }
  return failureCause ? { ...(words ?? { failureDetail: notice }), failureCause } : words
}
