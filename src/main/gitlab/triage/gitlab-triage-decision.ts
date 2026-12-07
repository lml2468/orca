import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'

export const ISSUE_KINDS = ['bug', 'feature', 'question', 'support', 'unknown'] as const
export const BUG_FIELDS = ['steps', 'expected', 'actual', 'version', 'environment'] as const

export const gitLabTriagePolicy = lazyZodSchema(() =>
  z.strictObject({
    dryRunEnabled: z.boolean().default(false),
    mode: z.enum(['dry_run', 'auto', 'paused']).optional(),
    autoLabels: z.boolean().default(false),
    autoComments: z.boolean().default(false),
    typeLabels: z.partialRecord(z.enum(ISSUE_KINDS), z.number().int().positive()).default({}),
    areaLabels: z
      .array(
        z.strictObject({ area: z.string().min(1).max(64), labelId: z.number().int().positive() })
      )
      .max(20)
      .default([]),
    bugRequiredFields: z
      .array(z.enum(BUG_FIELDS))
      .max(5)
      .default([...BUG_FIELDS])
  })
)

export type GitLabTriagePolicy = z.infer<typeof gitLabTriagePolicy>

export const gitLabTriageAssessment = lazyZodSchema(() =>
  z.strictObject({
    kind: z.enum(ISSUE_KINDS),
    area: z.string().max(64).nullable(),
    missingFields: z.array(z.enum(BUG_FIELDS)).max(5),
    evidenceRefs: z.array(z.string().max(32)).max(15),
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

export type GitLabTriageAssessment = z.infer<typeof gitLabTriageAssessment>
export type GitLabTriageLabel = { id: number; name: string }

const DETAIL_PROMPTS = {
  steps: 'Steps to reproduce',
  expected: 'Expected behavior',
  actual: 'Actual behavior',
  version: 'Affected version',
  environment: 'Operating system and environment'
} as const satisfies Record<(typeof BUG_FIELDS)[number], string>

export type GitLabTriageDecision =
  | {
      status: 'ready' | 'needs_details'
      assessment: GitLabTriageAssessment
      suggestedLabels: GitLabTriageLabel[]
      commentDraft: string | null
    }
  | { status: 'manual_review' | 'skipped'; reason: string }

export type GitLabTriageContext = {
  issue: { iid: number; title: string; description: string }
  notes: { id: number; body: string }[]
  candidates: { iid: number; title: string; summary?: string }[]
  policy: GitLabTriagePolicy
}

export function decideGitLabTriage(
  response: unknown,
  context: GitLabTriageContext,
  assignedLabels: string[],
  availableLabels: GitLabTriageLabel[]
): GitLabTriageDecision {
  const parsed = gitLabTriageAssessment.safeParse(response)
  if (!parsed.success) {
    return { status: 'manual_review', reason: 'invalid_model_output' }
  }
  const assessment = parsed.data
  const allowedReferences = new Set([
    'title',
    'description',
    ...context.notes.map((note) => `note:${note.id}`)
  ])
  const { policy } = context
  const area = policy.areaLabels.find((entry) => entry.area === assessment.area)
  const missing = new Set(assessment.missingFields)
  if (
    !assessment.evidenceRefs.length ||
    assessment.evidenceRefs.some((reference) => !allowedReferences.has(reference)) ||
    (assessment.area !== null && !area) ||
    assessment.duplicates.some(
      (duplicate) => !context.candidates.some((candidate) => candidate.iid === duplicate.issueIid)
    ) ||
    (assessment.kind !== 'bug' && missing.size > 0) ||
    [...missing].some((field) => !policy.bugRequiredFields.includes(field))
  ) {
    return { status: 'manual_review', reason: 'ungrounded_model_output' }
  }
  if (assessment.kind === 'unknown') {
    return { status: 'manual_review', reason: 'classification_uncertain' }
  }
  const eligible = new Map(availableLabels.map((label) => [label.id, label]))
  const canFill = (selected: GitLabTriageLabel, ids: number[]): boolean => {
    const scopeEnd = selected.name.indexOf('::')
    if (
      scopeEnd > 0 &&
      assignedLabels.some((label) => label.startsWith(selected.name.slice(0, scopeEnd + 2)))
    ) {
      return false
    }
    return ids.every((id) => {
      const label = eligible.get(id)
      return label !== undefined && !assignedLabels.includes(label.name)
    })
  }
  const suggested = new Map<number, GitLabTriageLabel>()
  const typeLabel = eligible.get(policy.typeLabels[assessment.kind] ?? 0)
  if (typeLabel && canFill(typeLabel, Object.values(policy.typeLabels))) {
    suggested.set(typeLabel.id, typeLabel)
  }
  const areaLabel = eligible.get(area?.labelId ?? 0)
  if (
    areaLabel &&
    canFill(
      areaLabel,
      policy.areaLabels.map(({ labelId }) => labelId)
    )
  ) {
    suggested.set(areaLabel.id, areaLabel)
  }
  return {
    status: missing.size ? 'needs_details' : 'ready',
    assessment: {
      ...assessment,
      missingFields: [...missing],
      evidenceRefs: [...new Set(assessment.evidenceRefs)],
      duplicates: assessment.duplicates.filter(
        (item, index, duplicates) =>
          duplicates.findIndex((dupe) => dupe.issueIid === item.issueIid) === index
      )
    },
    suggestedLabels: [...suggested.values()],
    commentDraft: missing.size
      ? [
          'Thanks for the report. Could you add these details?',
          '',
          ...[...missing].map((field) => `- ${DETAIL_PROMPTS[field]}`)
        ].join('\n')
      : null
  }
}
