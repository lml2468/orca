import {
  reportsExecutedAcceptance,
  specifiesAcceptanceCriteria
} from './gitlab-acceptance-evidence'
import {
  isFeatureProposal,
  statesDeliveryScope,
  statesFeatureScenario,
  supportsEdgeBehavior,
  supportsFeatureProblem
} from './gitlab-feature-evidence'
import { diagnosticAnchor, supportsReproductionSteps } from './gitlab-issue-diagnostic-evidence'
import { statesAnswer } from './gitlab-question-evidence'
import { documentsAcceptedHandoff, documentsWorkaround } from './gitlab-support-evidence'

type IssueEvidence = { source: string; quote: string }

const ASPIRATION = /\b(?:(?:we|they) want|would like|hope to)\b|\u5e0c\u671b/i

export function supportsIssueField(field: string, evidence: IssueEvidence, document: string) {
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
      return supportsFeatureProblem(evidence.quote)
    case 'useCase':
      return !isFeatureProposal(evidence.quote)
    case 'mainFlow':
      return (
        !isFeatureProposal(evidence.quote) &&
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
        !isFeatureProposal(evidence.quote) &&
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
