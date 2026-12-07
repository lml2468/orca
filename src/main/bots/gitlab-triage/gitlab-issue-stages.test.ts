import { expect, it } from 'vitest'
import { reportsExecutedAcceptance } from './gitlab-acceptance-evidence'
import {
  observedReproductionOutcome,
  supportsReproductionSteps
} from './gitlab-issue-diagnostic-evidence'
import { locateEvidenceQuote } from './gitlab-issue-evidence'
import { analyzeGitLabIssueStages } from './gitlab-issue-extraction'
import { decideGitLabIssueStages, type GitLabIssueStageInput } from './gitlab-issue-stages'
import { supportsIssueField } from './gitlab-issue-field-evidence'
import { explicitContextRequirement } from './gitlab-question-evidence'
import {
  confirmsNoAttempt,
  documentsAcceptedHandoff,
  explicitAttemptCondition,
  reportsAttemptWithOutcome
} from './gitlab-support-evidence'
import { gitLabTriagePolicy } from '../../gitlab/triage/gitlab-triage-decision'

function question(description: string): GitLabIssueStageInput {
  return {
    context: {
      issue: { iid: 1, title: 'Can I change routing?', description },
      notes: [],
      candidates: [],
      policy: gitLabTriagePolicy.parse({})
    },
    witness: 'issue-snapshot',
    assignedLabels: [],
    availableLabels: [],
    coverage: {
      titleTruncated: false,
      descriptionTruncated: false,
      notesOmitted: false,
      truncatedNoteIds: []
    }
  }
}

it('requires an explicit declaration of no attempt independently from its diagnostic relevance', () => {
  expect(confirmsNoAttempt('We need to export a report today.')).toBe(false)
  expect(confirmsNoAttempt('No one has tried yet, as far as I know?')).toBe(false)
  expect(confirmsNoAttempt('Nobody has restarted the worker.')).toBe(true)
  expect(confirmsNoAttempt('我还没有确认排查记录。')).toBe(false)
  expect(explicitAttemptCondition('Past attempts do not affect diagnosis.')).toBe(false)
  expect(
    explicitAttemptCondition('Knowing whether anyone retried will change what we inspect.')
  ).toBe(true)
  expect(explicitAttemptCondition('No one has restarted the worker.')).toBeUndefined()
})

it('does not treat a measurable acceptance criterion as the record of an executed check', () => {
  expect(
    reportsExecutedAcceptance('With three active users the export must contain three rows.')
  ).toBe(false)
  expect(reportsExecutedAcceptance('存在三条记录时，导出结果应包含三行。')).toBe(false)
  expect(
    reportsExecutedAcceptance('We ran the export with three records and got three data rows.')
  ).toBe(true)
  expect(reportsExecutedAcceptance('已执行验收，导出文件包含三行。')).toBe(true)
})

it('repairs a misplaced verbatim quote only if its source is unique', () => {
  const quote = 'Do guests see archived reports?'
  const selected = { source: 'title', quote: 'Permissions question' }
  const original = { source: 'description', text: `I need to confirm access. ${quote}` }
  expect(locateEvidenceQuote(quote, selected, [original])).toEqual({ source: 'description', quote })
  expect(
    locateEvidenceQuote(quote, selected, [original, { source: 'note:8', text: quote }])
  ).toBeNull()
  expect(locateEvidenceQuote('Guests see archived reports.', selected, [original])).toBeNull()
})

it('distinguishes a universal rule from an example environment or a conditional rule', () => {
  expect(explicitContextRequirement('All supported editions use the same definition.')).toBe(false)
  expect(explicitContextRequirement('Not all versions use the same definition.')).toBeUndefined()
  expect(explicitContextRequirement('The answer varies by client version.')).toBe(true)
  expect(explicitContextRequirement('I am using the desktop client.')).toBeUndefined()
})

it('requires an observed attempt outcome and a separate acknowledged handoff record', () => {
  expect(reportsAttemptWithOutcome('刚执行了退出并重新登录，之后仍然提示 403。')).toBe(true)
  expect(reportsAttemptWithOutcome('Should we log out and then check the permissions?')).toBe(false)
  expect(documentsAcceptedHandoff('The queue returned correlation ID req-120.')).toBe(false)
  expect(
    documentsAcceptedHandoff(
      'Lin has accepted the handoff. Next step is to review access in ticket OPS-12.'
    )
  ).toBe(true)
  expect(
    documentsAcceptedHandoff(
      'No one has accepted the handoff. Next step is to review access in ticket OPS-12.'
    )
  ).toBe(false)
})

it('recovers the observed failure in the reproduction record without treating an expectation as a result', () => {
  const steps = 'Open the preview and select Compact view.'
  expect(observedReproductionOutcome(`${steps} The sidebar disappears.`, steps)).toBe(
    'The sidebar disappears.'
  )
  expect(
    observedReproductionOutcome(`${steps} The sidebar should remain visible.`, steps)
  ).toBeUndefined()
  expect(
    observedReproductionOutcome(`${steps} The sidebar might disappear.`, steps)
  ).toBeUndefined()
  expect(observedReproductionOutcome('The sidebar disappeared.', steps)).toBeUndefined()
})

it('keeps a diagnostic occurrence separate from an executable reproduction path', () => {
  const log = 'At 11:15 UTC+08:00 the worker logged a missing item.'
  const steps = 'Open the inventory panel, then select Refresh.'
  expect(supportsReproductionSteps(log, log)).toBe(false)
  expect(supportsReproductionSteps(steps, steps)).toBe(true)
  expect(
    supportsReproductionSteps(steps, `${steps} There are no reliable reproduction steps.`)
  ).toBe(false)
})

it('requires evidence for a current problem, a declared boundary and a substantive answer', () => {
  const supports = (field: string, quote: string) =>
    supportsIssueField(field, { source: 'description', quote }, quote)
  expect(supports('problem', 'Could we add a compact report layout?')).toBe(false)
  expect(supports('problem', 'The current table makes people scroll to confirm totals.')).toBe(true)
  expect(supports('scope', 'Please add a compact report layout.')).toBe(false)
  expect(supports('scope', 'This release includes only the web report.')).toBe(true)
  expect(
    supports('answerRecord', 'The official guide, section 4, has a table for these files.')
  ).toBe(false)
  expect(supports('answerRecord', 'Can I open the archive in Viewer 5.1?')).toBe(false)
  expect(
    supports('answerRecord', 'Viewer 5.1 can open the archive. See section 4 of the guide.')
  ).toBe(true)
})

it('requires evidence for the condition and for the applicable fact before routing', () => {
  const input = question(
    'Routing permissions vary by role. Open project settings. See the routing guide.'
  )
  const grounded = {
    kind: 'question',
    classificationEvidence: { source: 'title', quote: 'Can I change routing?' },
    area: null,
    facts: [
      {
        field: 'question',
        state: 'present',
        evidence: { source: 'title', quote: 'Can I change routing?' }
      },
      {
        field: 'useCase',
        state: 'present',
        evidence: { source: 'description', quote: 'Open project settings.' }
      },
      {
        field: 'answerSource',
        state: 'present',
        evidence: { source: 'description', quote: 'See the routing guide.' }
      }
    ],
    conditions: [
      {
        condition: 'answerDependsOnContext',
        applies: true,
        evidence: { source: 'description', quote: 'Routing permissions vary by role.' }
      }
    ],
    duplicates: []
  }
  expect(decideGitLabIssueStages(input, grounded)).toMatchObject({
    status: 'staged',
    routeReady: false,
    stages: [
      { id: 'triage_ready', status: 'ready' },
      {
        id: 'answer_ready',
        status: 'blocked',
        blockers: [{ fields: ['answerConditions'], state: 'missing' }]
      },
      { id: 'closure_ready', status: 'waiting_for_previous_stage' }
    ]
  })
  expect(
    decideGitLabIssueStages(input, {
      ...grounded,
      conditions: [
        {
          condition: 'answerDependsOnContext',
          applies: false,
          evidence: { source: 'description', quote: 'Open project settings.' }
        }
      ]
    })
  ).toMatchObject({
    status: 'staged',
    routeReady: false,
    stages: [
      {},
      {
        blockers: [
          { fields: ['answerConditions'], state: 'uncertain', condition: 'answerDependsOnContext' }
        ]
      },
      {}
    ],
    commentDraft: null
  })
})

it('rejects template instructions and attachment markup as field evidence', () => {
  const input = question(
    '## Ayuda para la configuración\n<!-- Use the admin role -->\n![role](/uploads/fixture/role.png)'
  )
  const forged = {
    kind: 'question',
    classificationEvidence: { source: 'title', quote: 'Can I change routing?' },
    area: null,
    facts: [
      {
        field: 'answerConditions',
        state: 'present',
        evidence: { source: 'description', quote: 'Use the admin role' }
      }
    ],
    conditions: [],
    duplicates: []
  }
  expect(decideGitLabIssueStages(input, forged)).toEqual({
    status: 'manual_review',
    reason: 'ungrounded_model_output'
  })
  expect(
    decideGitLabIssueStages(input, {
      ...forged,
      facts: [{ ...forged.facts[0], evidence: { source: 'description', quote: 'role.png' } }]
    })
  ).toEqual({ status: 'manual_review', reason: 'ungrounded_model_output' })
})

it('keeps grounded field decisions when suggestions use an unconfigured area', () => {
  const input = question('The routing guide applies to all installations.')
  input.context.policy = gitLabTriagePolicy.parse({ typeLabels: { question: 14 } })
  input.availableLabels = [{ id: 14, name: 'type::question' }]
  const response = {
    kind: 'question',
    classificationEvidence: { source: 'title', quote: 'Can I change routing?' },
    area: 'Invented component',
    facts: [
      {
        field: 'question',
        state: 'present',
        evidence: { source: 'title', quote: 'Can I change routing?' }
      },
      { field: 'useCase', state: 'present', evidence: { source: 'title', quote: 'change routing' } }
    ],
    conditions: [
      {
        condition: 'answerDependsOnContext',
        applies: false,
        evidence: {
          source: 'description',
          quote: 'The routing guide applies to all installations.'
        }
      }
    ],
    duplicates: [{ issueIid: 4, reason: 'Not a supplied candidate' }]
  }
  expect(decideGitLabIssueStages(input, response)).toMatchObject({
    status: 'staged',
    kind: 'question',
    fields: { question: { state: 'present', evidenceRefs: ['title'] } },
    suggestedLabels: [{ id: 14, name: 'type::question' }],
    duplicates: []
  })
  expect(
    decideGitLabIssueStages(input, {
      ...response,
      facts: [
        { ...response.facts[0], evidence: { source: 'note:7', quote: 'Can I change routing?' } }
      ]
    })
  ).toEqual({ status: 'manual_review', reason: 'ungrounded_model_output' })
})

it('blocks a stage when review rejects an exact excerpt as evidence for the required field', async () => {
  const input = question('Routing permissions vary by role. The routing guide documents the rules.')
  input.context.notes = [{ id: 7, body: 'No project role was provided.' }]
  const extraction = await analyzeGitLabIssueStages(
    async (request) => {
      const prompt: {
        phase: string
        targets?: { name: string; field?: string }[]
        evidence: { id: number; text: string }[]
      } = JSON.parse(request.messages[1].content)
      if (prompt.phase === 'classification') {
        return { purpose: 'clarify_rule', ref: 1, contrastRef: null }
      }
      const claims: Record<string, string> = {
        question: 'Can I change routing?',
        useCase: 'change routing',
        answerSource: 'The routing guide documents the rules.'
      }
      return {
        area: null,
        duplicates: [],
        proofs: Object.fromEntries(
          prompt.targets?.map(({ name, field }) => {
            const claim = claims[field ?? '']
            const entry = prompt.evidence.find((excerpt) => claim && excerpt.text.includes(claim))
            const proof = entry
              ? { verdict: 'supported', ref: entry.id, quote: claim }
              : field
                ? { verdict: 'insufficient', ref: null, quote: null }
                : { verdict: 'applies', ref: 2, quote: 'Routing permissions vary by role.' }
            return [name, { reason: '', ...proof }]
          }) ?? []
        )
      }
    },
    input,
    AbortSignal.timeout(3_000)
  )
  expect(decideGitLabIssueStages(input, extraction)).toMatchObject({
    status: 'staged',
    routeReady: false,
    fields: {
      answerConditions: { state: 'missing', evidenceRefs: [] },
      answerRecord: { state: 'missing', evidenceRefs: [] }
    },
    stages: [
      { status: 'ready' },
      {
        status: 'blocked',
        blockers: expect.arrayContaining([{ fields: ['answerConditions'], state: 'missing' }])
      },
      { status: 'waiting_for_previous_stage' }
    ]
  })
})

it('requires a concrete diagnostic anchor before an intermittent bug becomes investigable', () => {
  const input = question(
    'Inventory sync skipped the last item. It should record every item. Build 17 on Linux. ' +
      'No reliable reproduction steps. No request ID is available. Logs are set to UTC+08:00.'
  )
  input.context.issue.title = 'Inventory sync skipped the last item'
  input.context.notes = [
    { id: 7, body: 'Request ID req-demo-500 is from an unrelated billing example.' }
  ]
  const proof = {
    kind: 'bug',
    classificationEvidence: { source: 'title', quote: input.context.issue.title },
    area: null,
    facts: [
      ['affectedSurface', 'Inventory sync'],
      ['actualBehavior', 'Inventory sync skipped the last item.'],
      ['expectedBehavior', 'It should record every item.'],
      ['affectedContext', 'Build 17 on Linux.'],
      ['reproductionSteps', 'No reliable reproduction steps.'],
      ['correlationId', 'No request ID is available.'],
      ['diagnosticWindow', 'Logs are set to UTC+08:00.']
    ].map(([field, quote]) => ({
      field,
      state: 'present',
      evidence: { source: 'description', quote }
    })),
    conditions: [],
    duplicates: []
  }
  expect(decideGitLabIssueStages(input, proof)).toMatchObject({
    status: 'staged',
    routeReady: false,
    stages: [{ status: 'ready' }, { status: 'blocked' }, { status: 'waiting_for_previous_stage' }]
  })
  input.context.notes.push({
    id: 8,
    body: 'At 10:07 UTC+08:00 the same sync failed again. The worker logged skipped final item.'
  })
  expect(decideGitLabIssueStages(input, proof)).toMatchObject({
    status: 'staged',
    routeReady: true,
    fields: {
      reproductionSteps: { state: 'missing' },
      correlationId: { state: 'missing' },
      diagnosticWindow: { state: 'present', evidenceRefs: ['note:8'] }
    }
  })
})
