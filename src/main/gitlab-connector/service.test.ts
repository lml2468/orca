import { z } from 'zod'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { GitLabHost, type GitLabHostDeps } from './service'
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

async function setup(settings: Partial<GitLabBotSettings>, analyze: GitLabHostDeps['analyze']) {
  const directory = mkdtempSync(join(tmpdir(), 'gitlab-'))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const timestamp = new Date(Date.now() + 1000).toISOString()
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
  const notes: { id: number; body: string; author: { id: number } }[] = []
  const network = { loseResponse: false, incomplete: false, visibility: 'private' }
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
      return json([issue])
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
      .object({ body: z.string().default(''), add_labels: z.string().default('') })
      .parse(JSON.parse(String(init?.body ?? '{}')))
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
      request,
      analyze,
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
    restart,
    host,
    network,
    mr,
    issue,
    notes,
    saved,
    state: (instance = host) => instance.command({ botId, action: 'state' })
  }
}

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

it('discards a superseded diff, edits only the recorded note and preserves a human correction', async () => {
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
  expect(s.notes.map((n) => n.body)).toEqual([expect.stringContaining(sha('d'))])
  s.notes[0].body = 'Human edit'
  s.mr.sha = sha('e')
  await host.tick(botId)
  expect((await s.state(host))?.history[0].state).toBe('uncertain')
  expect(s.notes.map((n) => n.body)).toEqual(['Human edit'])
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

it('invalidates a pending result when paused even if the provider ignores cancellation', async () => {
  const started = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<string>()
  const s = await setup({ issues: true }, () => async () => {
    started.resolve()
    return finished.promise
  })
  const running = s.host.tick(botId)
  await started.promise
  await s.host.command({ action: 'pause', botId, expectedId: s.saved.id })
  finished.resolve(triage)
  await running
  expect((await s.state())?.paused).toBe(true)
  expect(s.notes).toHaveLength(0)
})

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
