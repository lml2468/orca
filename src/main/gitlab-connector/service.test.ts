import { z } from 'zod'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { GitLabHost } from './service'
import { GitLabApi } from './api'
import { processNext } from './poller'
import { gitLabReader } from './reader'
import { bindingFile } from './registry'
import { reviewPosition, type ReviewPosition } from './review-api'
import { bindingSchema } from './state'
import { GITLAB_TASK_TOKEN, GITLAB_TASK_URL, withGitLabTask } from './task-channel'
import type { GitLabAnalysis, GitLabAnalyze } from './analysis'
import type { GitLabBotSettings } from '../../shared/bots/gitlab-connector'

const botId = 'bot'
const project = { id: 7, path_with_namespace: 'a/b', visibility: 'private', archived: false }
const triage = JSON.stringify({
  type: 'bug',
  area: 'login',
  priority: 'P2',
  reason: '@all\n/close',
  question: '',
  route: '',
  labels: ['bug', 'extra', 'type::urgent']
})
const review = JSON.stringify({ summary: 'Changed authentication', findings: [] })
const sha = (letter: string) => letter.repeat(40)

async function setup(
  settings: Partial<GitLabBotSettings>,
  analyze: (
    botId: string
  ) => (...args: Parameters<GitLabAnalyze>) => Promise<string | GitLabAnalysis>
) {
  const directory = mkdtempSync(join(tmpdir(), 'gitlab-'))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const timestamp = '2026-01-01T00:00:01.000Z'
  const item = {
    iid: 1,
    project_id: 7,
    title: 'login',
    state: 'opened',
    created_at: timestamp,
    updated_at: timestamp
  }
  const issue = { ...item, confidential: false, labels: ['manual'] }
  const mr = {
    ...item,
    sha: sha('a'),
    draft: false,
    source_project_id: 7,
    target_project_id: 7,
    target_branch: 'main'
  }
  const notes: { id: number; body: string; author: { id: number }; position?: ReviewPosition }[] =
    []
  const drafts: { id: number; author_id: number; note: string; position?: ReviewPosition }[] = []
  const draftResponse = (draft: (typeof drafts)[number]) => ({
    ...draft,
    position: draft.position ?? {
      position_type: 'text',
      head_sha: null,
      old_path: null,
      new_path: null
    }
  })
  let reviewer = 'unreviewed'
  const approvedBy: { user: { id: number } }[] = []
  let draftId = 0
  const network = {
    loseResponse: false,
    incomplete: false,
    visibility: 'private',
    issueOutsideWindow: false,
    reviewsAsComments: false
  }
  const request: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname.slice('/git/api/v4'.length)
    const json = Response.json
    const refs = { head_sha: mr.sha, base_sha: sha('1'), start_sha: sha('2') }
    const version = {
      id: 20,
      head_commit_sha: mr.sha,
      base_commit_sha: refs.base_sha,
      start_commit_sha: refs.start_sha
    }
    if (path === '/user') {
      return json({ id: 80, username: 'project_7_bot_a' })
    }
    if (path === '/projects/a%2Fb' || path === '/projects/7') {
      return json({ ...project, visibility: network.visibility })
    }
    const route = path.slice('/projects/7'.length)
    if (route === '/labels') {
      return json([{ name: 'bug' }, { name: 'extra' }])
    }
    if (route === '/issues') {
      return json(network.issueOutsideWindow ? [] : [issue])
    }
    if (route === '/merge_requests') {
      return json([mr])
    }
    if (route === '/merge_requests/1') {
      return json({ ...mr, diff_refs: network.incomplete ? null : refs })
    }
    if (route === '/merge_requests/1/versions') {
      return json([version])
    }
    if (route === '/merge_requests/1/versions/20') {
      return json({
        ...version,
        state: 'collected',
        diffs: [{ old_path: 'a', new_path: 'a', diff: '@@ -0,0 +1 @@\n+test' }]
      })
    }
    const data = z
      .object({
        body: z.string().default(''),
        add_labels: z.string().default(''),
        note: z.string().optional(),
        position: reviewPosition.optional(),
        sha: z.string().optional(),
        publish_review: z.boolean().optional()
      })
      .parse(JSON.parse(String(init?.body ?? '{}')))
    if (route === '/merge_requests/1/discussions') {
      return json(notes.map((note) => ({ notes: [note] })))
    }
    if (route === '/merge_requests/1/approvals' && init?.method === 'GET') {
      return json({ approved_by: approvedBy })
    }
    if (route === '/merge_requests/1/reviewers') {
      return json([{ user: { id: 80 }, state: reviewer }])
    }
    if (route === '/merge_requests/1/draft_notes') {
      if (init?.method === 'POST' && data.note) {
        const draft = { id: ++draftId, author_id: 80, note: data.note, position: data.position }
        drafts.push(draft)
        reviewer = 'review_started'
        return json(draftResponse(draft))
      }
      return json(drafts.map(draftResponse))
    }
    if (route.startsWith('/merge_requests/1/draft_notes/') && init?.method === 'DELETE') {
      const index = drafts.findIndex((draft) => route.endsWith(`/${draft.id}`))
      expect(index).toBeGreaterThanOrEqual(0)
      drafts.splice(index, 1)
      return new Response(null, { status: 204 })
    }
    const approving = route === '/merge_requests/1/approve'
    if ((route === '/merge_requests/1/notes' || approving) && init?.method === 'POST') {
      if (approving) {
        expect(data.sha).toBe(mr.sha)
        expect(data.publish_review).toBe(true)
        approvedBy.push({ user: { id: 80 } })
        reviewer = 'approved'
      } else {
        expect(data.body).toMatch(/^\/submit_review (reviewed|requested_changes)$/)
        reviewer =
          data.body.endsWith('requested_changes') && !network.reviewsAsComments
            ? 'requested_changes'
            : 'reviewed'
      }
      for (const draft of drafts.splice(0)) {
        notes.push({
          id: notes.length + 1,
          body: draft.note,
          author: { id: 80 },
          position: draft.position
        })
      }
      if (network.loseResponse) {
        throw new Error('Lost response')
      }
      return approving
        ? json({ approved_by: approvedBy }, { status: 201 })
        : json({ commands_changes: ['Submitted the current review.'] }, { status: 202 })
    }
    if (route === '/issues/1') {
      if (init?.method === 'PUT') {
        issue.labels.push(...data.add_labels.split(','))
      }
      return json(issue)
    }
    if (route.endsWith('/notes') && init?.method === 'GET') {
      return json(notes)
    }
    if (route.endsWith('/notes') && init?.method === 'POST') {
      const note = { id: notes.length + 1, author: { id: 80 }, body: data.body }
      notes.push(note)
      if (network.loseResponse) {
        throw new Error('Lost response')
      }
      return json(note)
    }
    if (route.endsWith('/notes/1') && init?.method === 'PUT') {
      notes[0].body = data.body
      return json(notes[0])
    }
    throw new Error('Unexpected request')
  }
  const restart = () =>
    new GitLabHost({
      directory,
      request: (url, init) => {
        expect(init?.method).toBe('GET')
        return request(url, init)
      },
      run: async (task, checkpoint, signal) => {
        const api = new GitLabApi(task.baseUrl, (path, method, body) =>
          request(`${task.baseUrl}/api/v4${path}`, { method, body: JSON.stringify(body) })
        )
        await processNext(task, {
          api,
          signal,
          current: () => signal.throwIfAborted(),
          save: () => checkpoint(task),
          analyze: async (...args) => {
            const output = await analyze(task.botId)(...args)
            return typeof output === 'string' ? { analysis: output } : output
          }
        })
      },
      enabled: () => true,
      secretStore: {
        describeProtectionGap: () => null,
        describeSealing: () => ({ kind: 'os-keychain' }),
        isEncryptionAvailable: () => true,
        encryptString: (s) => Buffer.from(s),
        decryptString: (b) => b.toString()
      }
    })
  const host = restart()
  const saved = await host.command({
    botId,
    action: 'save',
    expectedId: null,
    baseUrl: 'https://test.invalid:8443/git/',
    project: 'a/b',
    token: 'test',
    settings: {
      issues: false,
      reviews: false,
      targets: ['main'],
      labels: [],
      publish: true,
      ...settings
    }
  })
  if (!saved) {
    throw new Error('No connection')
  }
  return {
    directory,
    restart,
    host,
    network,
    mr,
    issue,
    notes,
    drafts,
    approvedBy,
    reviewerState: () => reviewer,
    saved,
    state: (instance = host) => instance.command({ botId, action: 'state' })
  }
}

it('rejects review submission before sending a request with the polling credential', async () => {
  const api = gitLabReader(
    'https://test.invalid',
    'reader',
    AbortSignal.timeout(5000),
    async () => {
      throw new Error('Unexpected network request')
    }
  )
  await expect(api.review(7, 1).submit('approve', sha('a'))).rejects.toThrow(
    'The polling credential is read-only.'
  )
})

it('strips the polling credential when the Bot claims its task', async () => {
  const { directory } = await setup({ issues: true }, () => async () => triage)
  const binding = bindingSchema.parse(
    JSON.parse(readFileSync(bindingFile(directory, botId), 'utf8'))
  )
  expect(binding.token).toBe('test')
  const signal = AbortSignal.timeout(5000)
  await withGitLabTask(
    binding,
    () => {},
    signal,
    async (env) => {
      const url = env[GITLAB_TASK_URL]
      const headers = { Authorization: `Bearer ${env[GITLAB_TASK_TOKEN]}` }
      const response = await fetch(`${url}/task`, { headers, signal })
      expect(response.status).toBe(200)
      const delivered = await response.json()
      expect(delivered).toMatchObject({ botId, projectId: 7 })
      expect(delivered).not.toHaveProperty('token')
      const completion = await fetch(`${url}/complete`, {
        method: 'POST',
        headers,
        signal,
        body: JSON.stringify(delivered)
      })
      expect(completion.status).toBe(204)
    }
  )
})

it('reconciles a lost POST after restart without duplicate labels or notes', async () => {
  const s = await setup({ issues: true, labels: ['bug'] }, () => async () => triage)
  s.network.loseResponse = true
  await s.host.tick(botId)
  expect((await s.state())?.queued).toBe(1)
  s.host.stop()
  const host = s.restart()
  await host.tick(botId, true)
  await host.tick(botId)
  expect((await s.state(host))?.history[0].state).toBe('published')
  expect(s.issue.labels).toEqual(['manual', 'bug'])
  expect(s.notes).toHaveLength(1)
  expect(s.notes[0].body).not.toMatch(/@all|\n\/close/)
})

it('submits one Comment review per eligible diff without editing published reviews', async () => {
  let runs = 0
  const s = await setup({ reviews: true }, () => async () => {
    if (++runs === 1) {
      s.mr.sha = sha('c')
    }
    return review
  })
  s.mr.draft = true
  await s.host.tick(botId)
  s.mr.draft = false
  s.network.incomplete = true
  await s.host.tick(botId)
  expect(runs).toBe(0)
  s.network.incomplete = false
  await s.host.tick(botId, true)
  expect(s.notes.map((n) => n.body)).toEqual([expect.stringContaining(sha('c'))])
  s.mr.title = 'Renamed'
  await s.host.tick(botId)
  expect(runs).toBe(2)
  s.mr.sha = sha('d')
  const host = s.restart()
  await host.tick(botId)
  expect(s.notes.map((n) => n.body)).toEqual([
    expect.stringContaining(sha('c')),
    expect.stringContaining(sha('d'))
  ])
  s.notes[0].body = 'Human edit'
  s.mr.sha = sha('e')
  await host.tick(botId)
  expect((await s.state(host))?.history[0].state).toBe('published')
  expect(s.notes.map((n) => n.body)).toEqual([
    'Human edit',
    expect.stringContaining(sha('d')),
    expect.stringContaining(sha('e'))
  ])
})

it('keeps preview results read-only across activation of automatic publishing', async () => {
  const s = await setup({ issues: true, labels: ['bug'], publish: false }, () => async () => triage)
  await s.host.tick(botId)
  expect((await s.state())?.history[0].state).toBe('preview')
  await s.host.command({
    action: 'save',
    botId,
    expectedId: s.saved.id,
    project: s.saved.project,
    baseUrl: s.saved.baseUrl,
    token: '',
    settings: { ...s.saved.settings, publish: true }
  })
  await s.host.tick(botId)
  expect(s.notes).toHaveLength(0)
  expect(s.issue.labels).toEqual(['manual'])
})

it('does not override decisions changed while the model was running', async () => {
  const s = await setup({ issues: true, labels: ['bug'] }, () => async () => {
    s.issue.labels.push('feature')
    return triage
  })
  await s.host.tick(botId)
  expect((await s.state())?.history[0].state).toBe('skipped')
  expect(s.issue.labels).toEqual(['manual', 'feature'])
  expect(s.notes).toHaveLength(0)
})

it.each(['pause', 'disconnect'] as const)(
  'discards a pending Bot result after %s',
  async (action) => {
    const started = Promise.withResolvers<void>()
    const finished = Promise.withResolvers<string>()
    const s = await setup({ issues: true }, () => async () => {
      started.resolve()
      return finished.promise
    })
    const running = s.host.tick(botId)
    await started.promise
    await s.host.command({ action, botId, expectedId: s.saved.id })
    finished.resolve(triage)
    await running
    const state = await s.state(s.restart())
    if (action === 'pause') {
      expect(state?.paused).toBe(true)
    } else {
      expect(state).toBeNull()
    }
    expect(s.notes).toHaveLength(0)
  }
)

it('refuses publication if the private project becomes public during the run', async () => {
  const s = await setup({ issues: true, labels: ['bug'] }, () => async () => {
    s.network.visibility = 'public'
    return triage
  })
  await s.host.tick(botId)
  expect((await s.state())?.history[0].state).toBe('failed')
  expect(s.issue.labels).toEqual(['manual'])
  expect(s.notes).toHaveLength(0)
})

it('never writes a finding for a line outside the pinned diff', async () => {
  const s = await setup(
    { reviews: true },
    () => async () =>
      JSON.stringify({
        summary: 'test',
        findings: [{ path: 'a', line: 2, severity: 'high', impact: 'test', fix: 'test' }]
      })
  )
  await s.host.tick(botId)
  expect((await s.state())?.history[0].state).toBe('failed')
  expect(s.notes).toHaveLength(0)
})

it('revisits an issue waiting for details when only its notes change', async () => {
  let runs = 0
  const s = await setup({ issues: true, labels: ['bug'] }, () => async (prompt) => {
    runs++
    return JSON.stringify({
      ...JSON.parse(triage),
      reason: prompt.includes('Firefox 136') ? 'Reproduced with Firefox 136' : 'Missing browser',
      question: prompt.includes('Firefox 136') ? '' : 'Which browser do you use?'
    })
  })
  await s.host.tick(botId)
  s.network.issueOutsideWindow = true
  s.notes.push({ id: 2, author: { id: 24 }, body: 'Firefox 136' })
  await s.restart().tick(botId)
  expect(s.notes.filter((note) => note.author.id === 80)).toEqual([
    { id: 1, author: { id: 80 }, body: expect.stringContaining('Reproduced with Firefox 136') }
  ])
  await s.host.tick(botId)
  expect(runs).toBe(2)
})

it('recovers a submitted Comment review after a lost response without duplicating its inline discussion', async () => {
  const s = await setup(
    { reviews: true },
    () => async () =>
      JSON.stringify({
        summary: 'One regression',
        findings: [{ path: 'a', line: 1, severity: 'high', impact: 'Broken', fix: 'Restore it' }]
      })
  )
  s.network.loseResponse = true
  await s.host.tick(botId)
  expect((await s.state())?.queued).toBe(1)
  const host = s.restart()
  await host.tick(botId, true)
  expect((await s.state(host))?.history[0].state).toBe('published')
  expect(s.notes).toHaveLength(2)
  expect(s.notes[1].position).toEqual({
    position_type: 'text',
    base_sha: sha('1'),
    start_sha: sha('2'),
    head_sha: sha('a'),
    old_path: 'a',
    new_path: 'a',
    new_line: 1,
    old_line: undefined
  })
})

it('leaves other pending GitLab review comments unpublished', async () => {
  const s = await setup({ reviews: true }, () => async () => review)
  const existing = { id: 81, author_id: 80, note: 'Pending comment from a separate review' }
  s.drafts.push(existing)
  await s.host.tick(botId)
  expect(s.drafts).toEqual([existing])
  expect(s.notes).toEqual([])
  expect((await s.state())?.history[0].state).toBe('uncertain')
})

it.each([
  ['comment', 'reviewed', 0],
  ['approve', 'approved', 1],
  ['request_changes', 'requested_changes', 0]
] as const)(
  'publishes the Bot-selected %s outcome with the same analysis',
  async (outcome, expected, approvals) => {
    const analysis = JSON.stringify({
      summary: 'One finding',
      findings: [{ path: 'a', line: 1, severity: 'high', impact: 'Broken', fix: 'Restore it' }]
    })
    const s = await setup({ reviews: true }, () => async () => ({ analysis, outcome }))
    await s.host.tick(botId)
    expect(s.notes).toHaveLength(2)
    expect(s.notes[1].position?.new_line).toBe(1)
    expect(s.reviewerState()).toBe(expected)
    expect(s.approvedBy).toHaveLength(approvals)
    expect((await s.state())?.history[0].state).toBe('published')
  }
)

it('does not confirm Request changes when GitLab records a Comment', async () => {
  const s = await setup({ reviews: true }, () => async () => ({
    analysis: review,
    outcome: 'request_changes'
  }))
  s.network.reviewsAsComments = true
  await s.host.tick(botId)
  await s.host.tick(botId, true)
  expect(s.notes).toHaveLength(1)
  expect(s.reviewerState()).toBe('reviewed')
  expect((await s.state())?.history[0].state).toBe('uncertain')
})
