import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { bindingFile } from './registry'
import { GitLabHost, type GitLabHostDeps } from './service'

const botId = 'bot'
const timestamp = '2026-01-01T00:00:01Z'
const sha = (letter: string) => letter.repeat(40)

async function setup(deliver: GitLabHostDeps['deliver']) {
  const directory = await mkdtemp(join(tmpdir(), 'gitlab-'))
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
  onTestFinished(async () => {
    vi.useRealTimers()
    await rm(directory, { force: true, recursive: true })
  })
  const item = {
    iid: 1,
    project_id: 7,
    state: 'opened',
    created_at: timestamp,
    updated_at: timestamp
  }
  const labels: string[] = []
  const issue = { ...item, confidential: false, labels }
  const mr = {
    ...item,
    sha: sha('a'),
    draft: false,
    source_project_id: 7,
    target_project_id: 7,
    target_branch: 'main'
  }
  const requests: string[] = []
  const request: typeof fetch = async (url, init) => {
    expect(init?.method).toBe('GET')
    expect(new Headers(init?.headers).get('private-token')).toBe('poll-credential')
    const path = new URL(String(url)).pathname.slice('/git/api/v4'.length)
    requests.push(path)
    switch (path) {
      case '/user':
        return Response.json({ id: 80, username: 'project_7_bot_reader' })
      case '/projects/7':
      case '/projects/a%2Fb':
        return Response.json({
          id: 7,
          path_with_namespace: 'a/b',
          visibility: 'private',
          archived: false
        })
      case '/projects/7/issues':
        return Response.json([issue])
      case '/projects/7/merge_requests':
        return Response.json([mr])
      default:
        throw new Error(`Unexpected GET ${path}`)
    }
  }
  const restart = () =>
    new GitLabHost({
      directory,
      enabled: () => true,
      request,
      deliver,
      secretStore: {
        describeProtectionGap: () => null,
        describeSealing: () => ({ kind: 'os-keychain' }),
        isEncryptionAvailable: () => true,
        encryptString: (text) => Buffer.from(text),
        decryptString: (bytes) => bytes.toString()
      }
    })
  const host = restart()
  const saved = await host.command({
    botId,
    action: 'save',
    expectedId: null,
    baseUrl: 'https://test.invalid:8443/git/',
    project: 'a/b',
    token: 'poll-credential',
    settings: { issues: true, reviews: true, targets: [] }
  })
  if (!saved) {
    throw new Error('No connection')
  }
  vi.advanceTimersByTime(2000)
  return {
    host,
    restart,
    saved,
    issue,
    mr,
    requests,
    file: bindingFile(directory, botId),
    state: (instance = host) => instance.command({ botId, action: 'state' })
  }
}

it('dequeues on admission without checking GitLab and delivers a later MR head once', async () => {
  const events: string[] = []
  const s = await setup(async (_botId, _eventId, text) => {
    events.push(text)
  })
  const polls = ['/projects/7', '/user', '/projects/7/issues', '/projects/7/merge_requests']
  s.requests.length = 0
  await s.host.tick(botId)
  expect(s.requests).toEqual(polls)
  expect((await s.state())?.queued).toBe(0)
  expect((await s.state())?.history.map(({ state }) => state)).toEqual(['delivered', 'delivered'])
  expect(events[1]).toContain(`"head":"${sha('a')}"`)
  expect(events.join()).not.toContain('poll-credential')

  s.issue.labels.push('bug')
  s.issue.updated_at = s.mr.updated_at = new Date(Date.now()).toISOString()
  await s.restart().tick(botId)
  expect(s.requests).toEqual([...polls, ...polls])
  expect(events).toHaveLength(2)

  s.mr.sha = sha('b')
  await s.restart().tick(botId)
  await s.restart().tick(botId)
  expect(events).toHaveLength(3)
  expect(events[2]).toContain(`"head":"${sha('b')}"`)
})

it('persists an unaccepted event and retries only its delivery with the same ID', async () => {
  const attempts: string[] = []
  const s = await setup(async (_botId, id, text) => {
    if (text.includes('"kind":"issue"')) {
      attempts.push(id)
      if (attempts.length === 1) {
        throw new Error('session unavailable')
      }
    }
  })
  await s.host.tick(botId)
  expect((await s.state())?.queued).toBe(1)
  expect((await s.state())?.history.map(({ state }) => state)).toContain('deliveryFailed')

  const restarted = s.restart()
  await restarted.tick(botId)
  expect(attempts).toHaveLength(1)
  vi.advanceTimersByTime(61000)
  await restarted.tick(botId)
  expect(attempts).toEqual([attempts[0], attempts[0]])
  expect((await s.state(restarted))?.queued).toBe(0)
})

it('does not replay old execution recovery jobs when loading a connection', async () => {
  const events: string[] = []
  const s = await setup(async (_botId, _id, text) => {
    events.push(text)
  })
  const { deliveredIssues, observedMRs, ...saved } = JSON.parse(await readFile(s.file, 'utf8'))
  await writeFile(
    s.file,
    JSON.stringify({
      ...saved,
      cursor: Date.now(),
      lastFull: Date.now(),
      settings: { ...saved.settings, publish: true, labels: ['bug'] },
      queue: [
        { kind: 'issue', iid: 1, attempts: 1, retryAt: 0, direct: { version: 'v1' } },
        { kind: 'mr', iid: 1, attempts: 0, retryAt: 0 }
      ],
      triaged: deliveredIssues,
      reviews: { ...observedMRs, 1: { head: sha('a'), target: 'main', draft: false } },
      history: [
        {
          id: 'old',
          kind: 'issue',
          iid: 1,
          at: Date.now(),
          state: 'uncertain',
          detail: 'Old history'
        }
      ]
    })
  )
  await s.host.tick(botId)
  await s.restart().tick(botId)
  expect(events).toHaveLength(1)
  expect(events[0]).toContain('"kind":"mr"')
  expect((await s.state())?.history.map(({ state }) => state)).toEqual(['delivered', 'legacy'])
})
