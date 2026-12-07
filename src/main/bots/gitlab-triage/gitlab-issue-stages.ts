import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import {
  explicitDiagnosticEvidence,
  observedReproductionOutcome
} from './gitlab-issue-diagnostic-evidence'
import { modelEvidence, type GitLabIssueStageInput } from './gitlab-issue-evidence'
import { supportsIssueField } from './gitlab-issue-field-evidence'
import { decideGitLabTriage } from '../../gitlab/triage/gitlab-triage-decision'
import {
  GITLAB_ISSUE_RULE_VERSION,
  GITLAB_ISSUE_RULES,
  GITLAB_ISSUE_TYPES,
  type GitLabIssueType
} from './gitlab-issue-rules'

export type { GitLabIssueStageInput } from './gitlab-issue-evidence'

type FieldState = 'present' | 'missing' | 'uncertain' | 'not_applicable'
type FieldResult = { state: FieldState; evidenceRefs: string[] }
type Blocker = { fields: readonly string[]; state: 'missing' | 'uncertain'; condition?: string }
type StageResult = {
  id: string
  status: 'ready' | 'blocked' | 'waiting_for_previous_stage' | 'awaiting_confirmation'
  blockers: Blocker[]
}

export type GitLabIssueStageDecision =
  | { status: 'manual_review'; reason: string }
  | {
      status: 'staged'
      schemaVersion: typeof GITLAB_ISSUE_RULE_VERSION
      kind: GitLabIssueType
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
  const extracted = parsed.data
  if (extracted.kind === 'unknown') {
    return { status: 'manual_review', reason: 'classification_uncertain' }
  }
  const { kind, facts, conditions, classificationEvidence } = extracted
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
  const fields: Record<string, FieldResult> = Object.fromEntries(
    Object.keys(rule.fields).map((field) => [
      field,
      { state: incomplete ? 'uncertain' : 'missing', evidenceRefs: [] }
    ])
  )
  for (const { field, state, evidence } of facts) {
    if (
      state !== 'present' ||
      supportsIssueField(field, evidence, sources.get(evidence.source) ?? '')
    ) {
      fields[field] = { state, evidenceRefs: [evidence.source] }
    }
  }
  if (
    kind === 'bug' &&
    fields.actualBehavior.state !== 'present' &&
    fields.reproductionSteps.state === 'present'
  ) {
    const reproduction = facts.find(({ field }) => field === 'reproductionSteps')?.evidence
    if (
      reproduction &&
      observedReproductionOutcome(sources.get(reproduction.source) ?? '', reproduction.quote)
    ) {
      fields.actualBehavior = { state: 'present', evidenceRefs: [reproduction.source] }
    }
  }
  if (kind === 'bug' || kind === 'support') {
    for (const field of ['correlationId', 'diagnosticWindow'] as const) {
      if (fields[field]?.state === 'present') {
        continue
      }
      const evidence = explicitDiagnosticEvidence(field, documents)
      if (evidence) {
        fields[field] = { state: 'present', evidenceRefs: [evidence.source] }
      }
    }
  }
  const conditionById = new Map(conditions.map((condition) => [condition.condition, condition]))
  const stages: StageResult[] = []
  for (const stage of rule.stages) {
    const blockers: Blocker[] = []
    for (const requirement of stage.requires) {
      if (typeof requirement !== 'string' && 'when' in requirement) {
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
          fields[requirement.field] = {
            state: 'not_applicable',
            evidenceRefs: [condition.evidence.source]
          }
          continue
        }
      }

      const alternatives =
        typeof requirement === 'string'
          ? [requirement]
          : 'any' in requirement
            ? requirement.any
            : [requirement.field]
      if (!alternatives.some((field) => fields[field]?.state === 'present')) {
        const state = alternatives.some((field) => fields[field]?.state === 'uncertain')
          ? 'uncertain'
          : 'missing'
        blockers.push({ fields: alternatives, state })
      }
    }
    const previous = stages.at(-1)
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
      blockers
    })
  }

  const routeReady = stages.find(({ id }) => id === rule.routeAt)?.status === 'ready'
  const area = input.context.policy.areaLabels.some(({ area }) => area === extracted.area)
    ? extracted.area
    : null
  const duplicates = extracted.duplicates.filter(({ issueIid }) =>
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
    fields,
    stages,
    routeReady,
    suggestedLabels: labels.suggestedLabels.filter(({ id }) => routeReady || id === typeId),
    commentDraft: questions.length ? [...new Set(questions)].map((q) => `- ${q}`).join('\n') : null,
    duplicates: labels.assessment.duplicates,
    coverage
  }
}
