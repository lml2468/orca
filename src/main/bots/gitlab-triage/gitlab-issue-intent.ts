import { requestsFeatureChange } from './gitlab-feature-evidence'
import type { GitLabIssueType } from './gitlab-issue-rules'
import { statesQuestion } from './gitlab-question-evidence'
import type { IssueExcerpt } from './gitlab-issue-evidence'

const WORKFLOW_GOAL =
  /\b(?:i|we) (?:need|have) to (?:publish|export|upload|submit|access|send|run|open|complete)\b/i
const BLOCKED_WORKFLOW =
  /\b(?:blocked|stuck|cannot|can't|returns? (?:HTTP )?[45]\d\d|access denied|permission denied)\b/i
const SUPPORT_INVESTIGATION =
  /\b(?:support|help desk|on-call) (?:\w+\s+){0,9}(?:investigat\w*|inspect\w*|diagnos\w*|unblock\w*)\b/i
const DIRECT_SUPPORT_REQUEST =
  /\b(?:please help (?:me |us )?(?:restore|unblock|provision|recover)|help me regain access)\b|\u8bf7\u5e2e(?:\u6211|\u6211\u4eec)(?:\u6062\u590d|\u89e3\u9664|\u6392\u67e5|\u5f00\u901a)|\u8bf7\u4e3a.{1,40}\u5f00\u901a/i
const TIME_BOUND_OPERATION =
  /\b(?:need|must|have to)\b[^.?!]{0,90}\b(?:before|by|today|tonight|this shift)\b|(?:\u4eca\u5929|\u4eca\u665a|\u672c\u73ed|\u4ea4\u63a5\u524d|\u622a\u6b62\u524d)[^\u3002\uff01\uff1f]{0,20}(?:\u9700\u8981|\u5fc5\u987b|\u8fd8\u8981|\u8981)|(?:\u524d|\u4ee5\u5185)[^\u3002\uff01\uff1f]{0,5}(?:\u9700\u8981|\u5fc5\u987b|\u8fd8\u8981|\u8981)/iu
const CURRENT_BLOCKER =
  /\b(?:stuck|queued|pending|blocked|access denied|permission denied)\b|\u5361\u5728|\u505c\u5728|\u4e00\u76f4(?:\u7b49\u5f85|\u6392\u961f)|\u65e0\u6743\u9650|\u672a\u6388\u4e88|\u65e0\u6cd5\u7ee7\u7eed/iu
const PRODUCT_BASELINE =
  /\b(?:used to|should|supposed to|expected (?:behavior|behaviour|result|to)|regression|after (?:the|an) (?:upgrade|update)|every time|data loss|corrupted)\b|\u5347\u7ea7(?:\u5230|\u540e)|\u6b64\u524d\u6b63\u5e38|\u4e4b\u524d\u53ef\u4ee5|\u6bcf\u6b21(?:\u90fd|\u90fd\u4f1a)|\u9884\u671f(?:\u884c\u4e3a|\u7ed3\u679c)|\u5e94\u8be5|\u5e94\u5f53|\u672c\u5e94|\u7406\u5e94|\u6570\u636e(?:\u635f\u574f|\u4e22\u5931)/iu

export function explicitIssueIntent(
  origin: string,
  evidence: IssueExcerpt[]
): { kind: GitLabIssueType; ref: number } | undefined {
  const original = evidence.filter(({ source }) => source === 'title' || source === 'description')
  const feature = original.find(({ text }) => requestsFeatureChange(text))
  const question = original.find(({ text }) => statesQuestion(text))
  const support =
    original.find(({ text }) => DIRECT_SUPPORT_REQUEST.test(text)) ??
    (!PRODUCT_BASELINE.test(origin)
      ? ((WORKFLOW_GOAL.test(origin) && BLOCKED_WORKFLOW.test(origin)
          ? original.find(({ text }) => SUPPORT_INVESTIGATION.test(text))
          : undefined) ??
        (CURRENT_BLOCKER.test(origin)
          ? original.find(({ text }) => TIME_BOUND_OPERATION.test(text))
          : undefined))
      : undefined)
  const intents = [
    feature && { kind: 'feature', ref: feature.id },
    question && { kind: 'question', ref: question.id },
    support && { kind: 'support', ref: support.id }
  ] satisfies ({ kind: GitLabIssueType; ref: number } | undefined)[]
  const explicit = intents.filter((intent) => intent !== undefined)
  return explicit.length === 1 ? explicit[0] : undefined
}
