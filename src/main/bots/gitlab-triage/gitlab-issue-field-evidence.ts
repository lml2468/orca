import {
  reportsExecutedAcceptance,
  specifiesAcceptanceCriteria
} from './gitlab-acceptance-evidence'
import {
  explicitFeatureEdgeCondition,
  identifiesFeatureActor,
  isFeatureProposal,
  quotesFeatureProposal,
  reportsCurrentFriction,
  statesDeliveryScope,
  statesEdgeBehavior,
  statesFeatureOutcome,
  statesFeatureScenario,
  supportsEdgeBehavior
} from './gitlab-feature-evidence'
import {
  diagnosticAnchor,
  identifiesAffectedSurface,
  supportsReproductionSteps
} from './gitlab-issue-diagnostic-evidence'
import type { IssueExcerpt } from './gitlab-issue-evidence'
import {
  explicitContextRequirement,
  identifiesRuleSource,
  statesAnswer,
  statesQuestion,
  statesQuestionUseCase
} from './gitlab-question-evidence'
import {
  confirmsNoAttempt,
  documentsAcceptedHandoff,
  documentsWorkaround,
  explicitAttemptCondition,
  reportsAttemptWithOutcome
} from './gitlab-support-evidence'
import type { GitLabIssueType } from './gitlab-issue-rules'

export type IssueEvidence = { source: string; quote: string }
type IssueProof = { verdict: string; evidence: IssueEvidence }

const ASPIRATION = /\b(?:(?:we|they) want|would like|hope to)\b|\u5e0c\u671b/i
const FEATURE_FACTS: Partial<Record<string, (text: string) => boolean>> = {
  actor: identifiesFeatureActor,
  useCase: statesFeatureScenario,
  problem: reportsCurrentFriction,
  desiredOutcome: statesFeatureOutcome,
  scope: statesDeliveryScope,
  acceptanceCriteria: specifiesAcceptanceCriteria,
  edgeBehavior: statesEdgeBehavior
}
const EXPLICIT_FACTS: Partial<Record<string, (text: string) => boolean>> = {
  attemptedActions: (text) => reportsAttemptWithOutcome(text) || confirmsNoAttempt(text),
  handoffRecord: documentsAcceptedHandoff,
  answerSource: identifiesRuleSource,
  answerRecord: (text) => identifiesRuleSource(text) && statesAnswer(text)
}
const CONDITIONS: Partial<Record<string, (text: string) => boolean | undefined>> = {
  attemptsAffectDiagnosis: explicitAttemptCondition,
  answerDependsOnContext: explicitContextRequirement,
  relevantEdges: explicitFeatureEdgeCondition
}

function excerptEvidence({ source, text }: IssueExcerpt): IssueEvidence {
  return { source, quote: text }
}

export function selectIssueFieldEvidence(
  kind: GitLabIssueType,
  field: string,
  proof: IssueProof | null,
  excerpts: IssueExcerpt[],
  sources: ReadonlyMap<string, string>
): IssueEvidence | undefined {
  const check = (kind === 'feature' ? FEATURE_FACTS[field] : undefined) ?? EXPLICIT_FACTS[field]
  const corroborated = (excerpt: IssueExcerpt) =>
    supportsIssueField(field, excerptEvidence(excerpt), sources.get(excerpt.source) ?? '', kind)
  const explicit = check
    ? excerpts.findLast((entry) => check(entry.text) && corroborated(entry))
    : field === 'question' && (!proof || identifiesRuleSource(proof.evidence.quote))
      ? excerpts.findLast(({ text }) => statesQuestion(text))
      : field === 'affectedSurface' && !proof
        ? excerpts.find(
            ({ source, text }) => source === 'description' && identifiesAffectedSurface(text)
          )
        : undefined
  if (explicit) {
    return excerptEvidence(explicit)
  }
  if (proof) {
    const { verdict, evidence } = proof
    const approved =
      field === 'acceptanceResults'
        ? verdict === 'observed'
        : field === 'attemptedActions'
          ? verdict === 'performed' ||
            (verdict === 'confirmed_none' && confirmsNoAttempt(evidence.quote))
          : verdict === 'supported'
    if (approved && supportsIssueField(field, evidence, sources.get(evidence.source) ?? '', kind)) {
      return evidence
    }
  }
  const scenario =
    kind === 'question' && field === 'useCase'
      ? excerpts.find(
          (entry) =>
            entry.source === 'description' &&
            statesQuestionUseCase(entry.text) &&
            corroborated(entry)
        )
      : undefined
  return scenario && excerptEvidence(scenario)
}

export function supportsIssueCondition(condition: string, applies: boolean, quote: string) {
  const explicit = CONDITIONS[condition]?.(quote)
  return explicit === undefined ? applies : explicit === applies
}

export function selectIssueConditionEvidence(
  condition: string,
  proof: IssueProof | null,
  excerpts: IssueExcerpt[]
): { applies: boolean; evidence: IssueEvidence } | undefined {
  const check = CONDITIONS[condition]
  const applies = excerpts.findLast(({ text }) => check?.(text) === true)
  const excluded = excerpts.findLast(({ text }) => check?.(text) === false)
  if (applies && excluded) {
    return undefined
  }
  const explicit = applies ?? excluded
  if (explicit) {
    return { applies: applies !== undefined, evidence: excerptEvidence(explicit) }
  }
  if (proof?.verdict === 'applies') {
    return { applies: true, evidence: proof.evidence }
  }
  return undefined
}

export function supportsIssueField(
  field: string,
  evidence: IssueEvidence,
  document: string,
  kind?: GitLabIssueType
) {
  switch (field) {
    case 'correlationId':
    case 'diagnosticWindow':
      return (
        diagnosticAnchor(field, evidence.quote) !== null &&
        (field !== 'correlationId' || diagnosticAnchor(field, document) !== null)
      )
    case 'reproductionSteps':
      return supportsReproductionSteps(evidence.quote, document)
    case 'problem':
      return (
        reportsCurrentFriction(evidence.quote) || !quotesFeatureProposal(evidence.quote, document)
      )
    case 'useCase':
      return kind === 'question'
        ? !isFeatureProposal(evidence.quote) || statesQuestionUseCase(evidence.quote)
        : !quotesFeatureProposal(evidence.quote, document)
    case 'mainFlow':
      return (
        !quotesFeatureProposal(evidence.quote, document) &&
        !statesFeatureScenario(evidence.quote) &&
        !ASPIRATION.test(evidence.quote)
      )
    case 'scope':
      return statesDeliveryScope(evidence.quote)
    case 'edgeBehavior':
      return supportsEdgeBehavior(evidence.quote)
    case 'acceptanceCriteria':
      return (
        specifiesAcceptanceCriteria(evidence.quote) &&
        !quotesFeatureProposal(evidence.quote, document) &&
        !ASPIRATION.test(evidence.quote)
      )
    case 'acceptanceResults':
      return reportsExecutedAcceptance(evidence.quote)
    case 'answerRecord':
      return statesAnswer(evidence.quote)
    case 'handoffRecord':
      return documentsAcceptedHandoff(evidence.quote)
    case 'workaroundRecord':
      return documentsWorkaround(evidence.quote)
    default:
      return true
  }
}
