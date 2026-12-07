import { expect, it } from 'vitest'
import { explicitFeatureEdgeCondition, statesFeatureOutcome } from './gitlab-feature-evidence'
import { supportsIssueField } from './gitlab-issue-field-evidence'
import { explicitIssueIntent } from './gitlab-issue-intent'
import {
  explicitAttemptCondition,
  identifiesScopedWorkflowResource
} from './gitlab-support-evidence'

function classify(description: string, note = '') {
  const evidence = [
    { id: 1, source: 'description', text: description },
    { id: 2, source: 'note:1', text: note }
  ]
  return explicitIssueIntent(description, evidence)
}

it('anchors clear requests in their original evidence even when a note is phrased as a question', () => {
  expect(classify('Could we pin a common view?', 'What is the right menu for this?')).toEqual({
    kind: 'feature',
    ref: 1
  })
  expect(classify('我想确认管理员能不能修改归档策略。')?.kind).toBe('question')
  expect(
    classify('I need to publish the roster. It returns 409. Support investigates the stale lock.')
      ?.kind
  ).toBe('support')
  expect(classify('The page returns 409 immediately after the upgrade.')).toBeUndefined()
})

it('does not confuse a negated troubleshooting dependency or a scope exclusion with a positive condition', () => {
  expect(explicitAttemptCondition('是否尝试刷新页面不影响下一步排查。')).toBe(false)
  expect(explicitAttemptCondition('是否尝试刷新页面会影响排查。')).toBe(true)
  expect(
    explicitFeatureEdgeCondition('This release does not include the mobile client.')
  ).toBeUndefined()
  expect(explicitFeatureEdgeCondition('Two concurrent claims can occur.')).toBe(true)
})

it('distinguishes proposals, definitions and a restored workflow from other field evidence', () => {
  const supports = (field: string, quote: string) =>
    supportsIssueField(field, { source: 'description', quote }, quote)
  const proposal = 'Could we bookmark this view in one click?'
  for (const field of ['problem', 'useCase', 'mainFlow', 'acceptanceCriteria']) {
    expect(supports(field, proposal)).toBe(false)
  }
  const activity = 'During the weekly check, coordinators set three region filters.'
  expect(supports('useCase', activity)).toBe(true)
  expect(supports('mainFlow', activity)).toBe(false)
  expect(supports('acceptanceCriteria', activity)).toBe(false)
  expect(statesFeatureOutcome(activity)).toBe(false)
  expect(statesFeatureOutcome('Could we pin a filter so that supervisors can reopen it?')).toBe(
    true
  )
  expect(
    supports(
      'acceptanceCriteria',
      'If the filter has one match, Show results must list exactly one row.'
    )
  ).toBe(true)
  expect(supports('answerRecord', 'The glossary defines T+1 as the next trading date.')).toBe(true)
  expect(supports('answerRecord', 'The glossary has a table for this term.')).toBe(false)
  expect(supports('workaroundRecord', 'After the retry, the file opened normally.')).toBe(false)
  expect(supports('scope', 'Product has yet to decide what this release will cover.')).toBe(false)
  expect(supports('scope', 'This release covers the web client.')).toBe(true)
  expect(
    identifiesScopedWorkflowResource(
      'I need to publish the roster for Clinic Scheduling with the Admin role.'
    )
  ).toBe(true)
  expect(identifiesScopedWorkflowResource('I need to publish a file for Monday.')).toBe(false)
})
