import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { z } from 'zod'
import { analyzeGitLabIssueStages } from '../../main/bots/gitlab-triage/gitlab-issue-extraction'
import { modelEvidence } from '../../main/bots/gitlab-triage/gitlab-issue-evidence'
import { gitLabIssueTemplates } from '../../main/bots/gitlab-triage/gitlab-issue-rules'
import {
  decideGitLabIssueStages,
  type GitLabIssueStageInput
} from '../../main/bots/gitlab-triage/gitlab-issue-stages'
import { gitLabTriagePolicy } from '../../main/gitlab/triage/gitlab-triage-decision'
import baseline from './gitlab-issue-triage-baseline.json'
import cases from './gitlab-issue-triage-cases.json'
import replies from './gitlab-issue-triage-replies.json'

type FieldCheck = { state: string; ref?: string }
type ExpectedSnapshot = {
  fields: Partial<Record<string, FieldCheck>>
  stages: Partial<Record<string, string>>
  condition: readonly (string | boolean)[] | null
}
type Fixture = {
  key: string
  kind: string
  iid: number
  noteId: number
  title: string
  body: string
  note: string
  template: string | null
  expected: ExpectedSnapshot[]
}

const conditionFields: Record<string, string> = {
  answerDependsOnContext: 'answerConditions',
  attemptsAffectDiagnosis: 'attemptedActions',
  relevantEdges: 'edgeBehavior'
}
const recordings: Record<string, Record<string, unknown>> = replies
const recordedPurpose = {
  bug: 'report_defect',
  feature: 'change_capability',
  question: 'clarify_rule',
  support: 'unblock_operation',
  unknown: 'unclear'
}
const priorClassification = z.object({
  kind: z.enum(['bug', 'feature', 'question', 'support', 'unknown']),
  ref: z.number().int()
})
const templates = gitLabIssueTemplates()
const policy = gitLabTriagePolicy.parse({ typeLabels: { bug: 1 } })
const fixtures: Fixture[] = [...cases.original, ...cases.added]

it('keeps the frozen issue snapshots and historical stage regressions in the replay', () => {
  for (const [file, digest] of [
    ['gitlab-issue-triage-cases.json', baseline.casesSha256],
    ['gitlab-issue-triage-replies.json', baseline.repliesSha256]
  ]) {
    const contents = readFileSync(join(process.cwd(), 'src', 'cli', 'bot-automation-eval', file))
    expect(createHash('sha256').update(contents).digest('hex'), file).toBe(digest)
  }
  expect([cases.original.length, cases.added.length]).toEqual([12, 8])
  expect(baseline.historicalPrematurePromotions).toHaveLength(7)
  for (const { snapshot, stage } of baseline.historicalPrematurePromotions) {
    const [key, phase] = snapshot.split(':')
    const fixture = fixtures.find((entry) => entry.key === key)
    expect(fixture?.expected[phase === 'issue' ? 0 : 1].stages[stage], snapshot).toBe('blocked')
    expect(recordings[snapshot], snapshot).toBeDefined()
  }
})

for (const fixture of fixtures) {
  for (const [index, expected] of fixture.expected.entries()) {
    const key = `${fixture.key}:${index === 0 ? 'issue' : 'note'}`
    it(`replays ${key}`, async () => {
      const template = templates.find(({ filename }) => filename === fixture.template)
      const input: GitLabIssueStageInput = {
        context: {
          issue: {
            iid: fixture.iid,
            title: fixture.title,
            description: template ? `${template.markdown}\n${fixture.body}` : fixture.body
          },
          notes: index === 0 ? [] : [{ id: fixture.noteId, body: fixture.note }],
          candidates: [],
          policy
        },
        witness: key,
        assignedLabels: [],
        availableLabels: [{ id: 1, name: 'p2-fixture-bug' }],
        coverage: {
          titleTruncated: false,
          descriptionTruncated: false,
          notesOmitted: false,
          truncatedNoteIds: []
        }
      }
      const snapshot = recordings[key]
      const unused = new Set(Object.keys(snapshot))
      const extracted = await analyzeGitLabIssueStages(
        async ({ messages }) => {
          const { phase, kind, targets } = JSON.parse(messages[1].content)
          const take = (request: string) => {
            expect(unused.delete(request), `recorded model reply for ${request}`).toBe(true)
            return snapshot[request]
          }
          if (phase === 'classification') {
            // The historical recording predates separate purpose and defect-evidence keys.
            const { kind: recorded, ref } = priorClassification.parse(take('classification'))
            return {
              purpose: recordedPurpose[recorded],
              ref,
              contrastRef: recorded === 'bug' ? ref : null
            }
          }
          const advice = unused.has(`advice:${kind}`) ? take(`advice:${kind}`) : undefined
          return {
            ...z.object({ area: z.unknown(), duplicates: z.unknown() }).safeParse(advice).data,
            proofs: Object.fromEntries(
              z
                .array(z.object({ name: z.string() }))
                .parse(targets)
                .map(({ name }) => {
                  const request = `verify:${kind}:${name}`
                  return [
                    name,
                    unused.has(request)
                      ? take(request)
                      : { verdict: 'insufficient', ref: null, quote: null, reason: '' }
                  ]
                })
            )
          }
        },
        input,
        AbortSignal.timeout(5_000)
      )
      expect([...unused]).toEqual([])
      const result = decideGitLabIssueStages(input, extracted)
      expect(result.status === 'staged' && result.kind).toBe(fixture.kind)
      if (result.status !== 'staged') {
        return
      }
      const sources = new Map(
        modelEvidence(input).documents.map(({ source, text }) => [source, text])
      )
      expect(sources.get(result.classificationEvidence.source)).toContain(
        result.classificationEvidence.quote
      )
      for (const [field, value] of Object.entries(result.fields)) {
        if (value.state === 'present' || value.state === 'not_applicable') {
          expect(
            value.evidence?.map(({ source }) => source),
            field
          ).toEqual(value.evidenceRefs)
          for (const { source, quote } of value.evidence ?? []) {
            expect(sources.get(source), field).toContain(quote)
          }
        }
      }
      expect(Object.fromEntries(result.stages.map(({ id, status }) => [id, status]))).toEqual(
        expected.stages
      )
      for (const regression of baseline.historicalPrematurePromotions) {
        if (regression.snapshot === key) {
          const status = result.stages.find(({ id }) => id === regression.stage)?.status
          expect(status, `${key} historically reached ${regression.historical}`).toBe('blocked')
        }
      }
      for (const [field, value] of Object.entries(expected.fields)) {
        if (!value) {
          throw new Error(`Missing field expectation for ${key}: ${field}`)
        }
        const { state, ref } = value
        expect(result.fields[field]?.state, field).toBe(state)
        if (ref) {
          expect(result.fields[field].evidenceRefs, field).toContain(
            ref === 'note' ? `note:${fixture.noteId}` : ref
          )
        }
      }
      if (expected.condition) {
        const [condition, applies] = expected.condition
        if (typeof condition !== 'string' || typeof applies !== 'boolean') {
          throw new Error(`Invalid condition expectation for ${key}`)
        }
        expect(
          result.stages.flatMap(({ blockers }) => blockers).some((b) => b.condition === condition)
        ).toBe(false)
        expect(result.fields[conditionFields[condition]].state === 'not_applicable').toBe(!applies)
      }
    })
  }
}
