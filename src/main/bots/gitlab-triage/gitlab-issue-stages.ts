import { createHash } from 'node:crypto'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import {
  explicitDiagnosticEvidence,
  observedReproductionOutcome
} from './gitlab-issue-diagnostic-evidence'
import { modelEvidence, type GitLabIssueStageInput } from './gitlab-issue-evidence'
import {
  supportsIssueCondition,
  supportsIssueField,
  type IssueEvidence
} from './gitlab-issue-field-evidence'
import { decideGitLabTriage } from '../../gitlab/triage/gitlab-triage-decision'
import {
  GITLAB_ISSUE_RULE_VERSION,
  GITLAB_ISSUE_RULES,
  GITLAB_ISSUE_TYPES,
  type GitLabIssueType
} from './gitlab-issue-rules'

export type { GitLabIssueStageInput } from './gitlab-issue-evidence'

type FieldState = 'present' | 'missing' | 'uncertain' | 'not_applicable'
type FieldResult = { state: FieldState; evidenceRefs: string[]; evidence?: IssueEvidence[] }
type Blocker = { fields: readonly string[]; state: 'missing' | 'uncertain'; condition?: string }
type StageResult = {
  id: string
  status: 'ready' | 'blocked' | 'waiting_for_previous_stage' | 'awaiting_confirmation'
  blockers: Blocker[]
  confirmationRevision?: string
}

export type GitLabIssueStageDecision =
  | { status: 'manual_review'; reason: string }
  | {
      status: 'staged'
      schemaVersion: typeof GITLAB_ISSUE_RULE_VERSION
      kind: GitLabIssueType
      classificationEvidence: IssueEvidence
      fields: Record<string, FieldResult>
      stages: StageResult[]
      routeReady: boolean
      suggestedLabels: { id: number; name: string }[]
      commentDraft: string | null
      duplicates: { issueIid: number; reason: string }[]
      coverage: GitLabIssueStageInput['coverage'] & { inaccessibleAttachments: boolean }
    }

const evidenceSchema = lazyZodSchema(() =>
  z.strictObject({ source: z.string().max(40), quote: z.string().min(2).max(300) })
)
const extraction = lazyZodSchema(() =>
  z.strictObject({
    kind: z.enum([...GITLAB_ISSUE_TYPES, 'unknown']),
    classificationEvidence: evidenceSchema.nullable(),
    area: z.string().max(64).nullable(),
    facts: z
      .array(
        z.strictObject({
          field: z.string().max(64),
          state: z.enum(['present', 'uncertain']),
          evidence: evidenceSchema
        })
      )
      .max(25),
    conditions: z
      .array(
        z.strictObject({
          condition: z.string().max(64),
          applies: z.boolean(),
          evidence: evidenceSchema
        })
      )
      .max(8),
    duplicates: z
      .array(
        z.strictObject({
          issueIid: z.number().int().positive(),
          reason: z.string().min(1).max(240)
        })
      )
      .max(3)
  })
)

export function decideGitLabIssueStages(
  input: GitLabIssueStageInput,
  response: unknown
): GitLabIssueStageDecision {
  const parsed = extraction.safeParse(response)
  if (!parsed.success) {
    return { status: 'manual_review', reason: 'invalid_model_output' }
  }
  const { kind, facts, conditions, classificationEvidence } = parsed.data
  if (kind === 'unknown') {
    return { status: 'manual_review', reason: 'classification_uncertain' }
  }
  const rule = GITLAB_ISSUE_RULES[kind]
  const { documents, coverage } = modelEvidence(input)
  const sources = new Map(documents.map(({ source, text }) => [source, text]))
  const supported = (ref: z.infer<typeof evidenceSchema>) => {
    const quote = ref.quote.trim()
    return (
      quote.length >= 2 && /[\p{L}\p{N}]/u.test(quote) && sources.get(ref.source)?.includes(quote)
    )
  }

  if (
    !classificationEvidence ||
    !supported(classificationEvidence) ||
    facts.some(
      ({ field, evidence }) => !Object.hasOwn(rule.fields, field) || !supported(evidence)
    ) ||
    conditions.some(
      ({ condition, evidence }) =>
        !Object.hasOwn(rule.conditions, condition) || !supported(evidence)
    ) ||
    new Set(facts.map(({ field }) => field)).size !== facts.length ||
    new Set(conditions.map(({ condition }) => condition)).size !== conditions.length
  ) {
    return { status: 'manual_review', reason: 'ungrounded_model_output' }
  }

  const mappedTypeNames = new Set(
    Object.entries(input.context.policy.typeLabels)
      .filter(([type]) => type !== kind)
      .flatMap(([, id]) =>
        input.availableLabels.filter((label) => label.id === id).map(({ name }) => name)
      )
  )
  if (input.assignedLabels.some((label) => mappedTypeNames.has(label))) {
    return { status: 'manual_review', reason: 'existing_type_conflicts' }
  }

  const incomplete =
    coverage.titleTruncated ||
    coverage.descriptionTruncated ||
    coverage.notesOmitted ||
    coverage.truncatedNoteIds.length > 0 ||
    coverage.inaccessibleAttachments
  const fieldWithEvidence = (state: FieldState, evidence: IssueEvidence): FieldResult => ({
    state,
    evidenceRefs: [evidence.source],
    evidence: [evidence]
  })
  const fields: Record<string, FieldResult> = Object.fromEntries(
    Object.keys(rule.fields).map((field) => [
      field,
      { state: incomplete ? 'uncertain' : 'missing', evidenceRefs: [] }
    ])
  )
  for (const { field, state, evidence } of facts) {
    if (
      state !== 'present' ||
      supportsIssueField(field, evidence, sources.get(evidence.source) ?? '', kind)
    ) {
      fields[field] = fieldWithEvidence(state, evidence)
    }
  }
  if (
    kind === 'bug' &&
    fields.actualBehavior.state !== 'present' &&
    fields.reproductionSteps.state === 'present'
  ) {
    const reproduction = facts.find(({ field }) => field === 'reproductionSteps')?.evidence
    if (reproduction) {
      const outcome = observedReproductionOutcome(
        sources.get(reproduction.source) ?? '',
        reproduction.quote
      )
      if (outcome) {
        fields.actualBehavior = fieldWithEvidence('present', {
          source: reproduction.source,
          quote: outcome
        })
      }
    }
  }
  if (kind === 'bug' || kind === 'support') {
    for (const field of ['correlationId', 'diagnosticWindow'] as const) {
      if (fields[field]?.state === 'present') {
        continue
      }
      const evidence = explicitDiagnosticEvidence(field, documents)
      if (evidence) {
        fields[field] = fieldWithEvidence('present', evidence)
      }
    }
  }
  const conditionById = new Map(
    conditions
      .filter(({ condition, applies, evidence }) =>
        supportsIssueCondition(condition, applies, evidence.quote)
      )
      .map((condition) => [condition.condition, condition])
  )
  const stages: StageResult[] = []
  const requiredFacts = new Set<string>()
  const requiredConditions = new Set<string>()
  for (const stage of rule.stages) {
    const blockers: Blocker[] = []
    for (const requirement of stage.requires) {
      const alternatives =
        typeof requirement === 'string'
          ? [requirement]
          : 'any' in requirement
            ? requirement.any
            : [requirement.field]
      alternatives.forEach((field) => requiredFacts.add(field))
      if (typeof requirement !== 'string' && 'when' in requirement) {
        requiredConditions.add(requirement.when)
        const condition = conditionById.get(requirement.when)
        if (!condition) {
          blockers.push({
            fields: [requirement.field],
            state: 'uncertain',
            condition: requirement.when
          })
          continue
        }
        if (!condition.applies) {
          fields[requirement.field] = fieldWithEvidence('not_applicable', condition.evidence)
          continue
        }
      }

      if (!alternatives.some((field) => fields[field]?.state === 'present')) {
        const state = alternatives.some((field) => fields[field]?.state === 'uncertain')
          ? 'uncertain'
          : 'missing'
        blockers.push({ fields: alternatives, state })
      }
    }
    const previous = stages.at(-1)
    const confirmationRevision =
      stage.confirmation && blockers.length === 0
        ? createHash('sha256')
            .update(
              JSON.stringify([
                GITLAB_ISSUE_RULE_VERSION,
                kind,
                stage.id,
                [...requiredFacts].map((field) => [field, fields[field]]),
                [...requiredConditions].map((condition) => [
                  condition,
                  conditionById.get(condition)
                ])
              ])
            )
            .digest('hex')
        : undefined
    stages.push({
      id: stage.id,
      status:
        previous && previous.status !== 'ready'
          ? 'waiting_for_previous_stage'
          : blockers.length
            ? 'blocked'
            : stage.confirmation
              ? 'awaiting_confirmation'
              : 'ready',
      blockers,
      ...(confirmationRevision ? { confirmationRevision } : {})
    })
  }

  const routeReady = stages.find(({ id }) => id === rule.routeAt)?.status === 'ready'
  const area = input.context.policy.areaLabels.some(({ area }) => area === parsed.data.area)
    ? parsed.data.area
    : null
  const duplicates = parsed.data.duplicates.filter(({ issueIid }) =>
    input.context.candidates.some(({ iid }) => iid === issueIid)
  )
  const labels = decideGitLabTriage(
    {
      kind,
      area,
      missingFields: [],
      evidenceRefs: [classificationEvidence.source],
      duplicates
    },
    input.context,
    input.assignedLabels,
    input.availableLabels
  )
  if (labels.status !== 'ready') {
    return { status: 'manual_review', reason: 'ungrounded_model_output' }
  }
  const typeId = input.context.policy.typeLabels[kind]
  const blocked = stages.find(({ status }) => status === 'blocked')
  const questions =
    blocked?.blockers.flatMap(({ state, fields: blockedFields }) => {
      const [first] = blockedFields
      return state === 'missing' && first && rule.ask[first] ? [rule.ask[first]] : []
    }) ?? []
  return {
    status: 'staged',
    schemaVersion: GITLAB_ISSUE_RULE_VERSION,
    kind,
    classificationEvidence,
    fields,
    stages,
    routeReady,
    suggestedLabels: labels.suggestedLabels.filter(({ id }) => routeReady || id === typeId),
    commentDraft: questions.length ? [...new Set(questions)].map((q) => `- ${q}`).join('\n') : null,
    duplicates: labels.assessment.duplicates,
    coverage
  }
}
