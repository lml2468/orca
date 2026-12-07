import { requestsFeatureChange } from './gitlab-feature-evidence'
import type { GitLabIssueType } from './gitlab-issue-rules'
import { statesQuestion } from './gitlab-question-evidence'

type Excerpt = { id: number; source: string; text: string }

const WORKFLOW_GOAL =
  /\b(?:i|we) (?:need|have) to (?:publish|export|upload|submit|access|send|run|open|complete)\b/i
const BLOCKED_WORKFLOW =
  /\b(?:blocked|stuck|cannot|can't|returns? (?:HTTP )?[45]\d\d|access denied|permission denied)\b/i
const SUPPORT_INVESTIGATION =
  /\b(?:support|help desk|on-call) (?:\w+\s+){0,9}(?:investigat\w*|inspect\w*|diagnos\w*|unblock\w*)\b/i
const DIRECT_SUPPORT_REQUEST =
  /\b(?:please help (?:me |us )?(?:restore|unblock|provision|recover)|help me regain access)\b|\u8bf7\u5e2e(?:\u6211|\u6211\u4eec)(?:\u6062\u590d|\u89e3\u9664|\u6392\u67e5|\u5f00\u901a)|\u8bf7\u4e3a.{1,40}\u5f00\u901a/i

export function explicitIssueIntent(
  origin: string,
  evidence: Excerpt[]
): { kind: GitLabIssueType; ref: number } | undefined {
  const original = evidence.filter(({ source }) => source === 'title' || source === 'description')
  const feature = original.find(({ text }) => requestsFeatureChange(text))
  const question = original.find(({ text }) => statesQuestion(text))
  const support =
    original.find(({ text }) => DIRECT_SUPPORT_REQUEST.test(text)) ??
    (WORKFLOW_GOAL.test(origin) && BLOCKED_WORKFLOW.test(origin)
      ? original.find(({ text }) => SUPPORT_INVESTIGATION.test(text))
      : undefined)
  const intents = [
    feature && { kind: 'feature', ref: feature.id },
    question && { kind: 'question', ref: question.id },
    support && { kind: 'support', ref: support.id }
  ] satisfies ({ kind: GitLabIssueType; ref: number } | undefined)[]
  const explicit = intents.filter((intent) => intent !== undefined)
  return explicit.length === 1 ? explicit[0] : undefined
}
