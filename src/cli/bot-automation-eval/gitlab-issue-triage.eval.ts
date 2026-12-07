import { expect, it } from 'vitest'
import { analyzeGitLabIssueStages } from '../../main/bots/gitlab-triage/gitlab-issue-extraction'
import { gitLabIssueTemplates } from '../../main/bots/gitlab-triage/gitlab-issue-rules'
import {
  decideGitLabIssueStages,
  type GitLabIssueStageInput
} from '../../main/bots/gitlab-triage/gitlab-issue-stages'
import { gitLabTriagePolicy } from '../../main/gitlab/triage/gitlab-triage-decision'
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
const templates = gitLabIssueTemplates()
const policy = gitLabTriagePolicy.parse({ typeLabels: { bug: 1 } })
const fixtures: Fixture[] = [...cases.original, ...cases.added]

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
          const { phase, kind, field, condition } = JSON.parse(messages[1].content)
          const request = [phase, kind, field ?? condition].filter(Boolean).join(':')
          expect(unused.delete(request), `recorded model reply for ${request}`).toBe(true)
          return snapshot[request]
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
      expect(Object.fromEntries(result.stages.map(({ id, status }) => [id, status]))).toEqual(
        expected.stages
      )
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
