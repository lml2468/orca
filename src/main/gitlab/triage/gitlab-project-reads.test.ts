import { createServer } from 'node:http'
import { expect, it } from 'vitest'
import { readGitLabIssueSnapshot } from './gitlab-project-reads'

it('excludes sensitive candidate content and reserves space for the triggering visible note', async () => {
  const issue = {
    iid: 1,
    project_id: 42,
    state: 'opened',
    confidential: false,
    labels: [],
    issue_type: 'issue',
    title: 'Delayed export',
    description: 'Export takes longer than before.'
  }
  const incident = { ...issue, iid: 2, issue_type: 'incident', description: 'Restricted content.' }
  const notes = Array.from({ length: 16 }, (_, index) => ({
    id: 100 - index,
    body: 'Observed after export.',
    author: { id: 3 },
    system: false
  }))
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    const path = url.pathname.replace('/api/v4/projects/42/', '')
    const replies: Record<string, unknown> = {
      'issues/1': issue,
      'issues/2': incident,
      'issues/1/notes': notes,
      'issues/1/notes/71': { ...notes[0], id: 71, internal: true },
      issues: [
        issue,
        incident,
        { ...issue, iid: 3, confidential: true },
        {
          ...issue,
          iid: 4,
          labels: ['security::manual']
        },
        { ...issue, iid: 5 }
      ],
      labels: []
    }
    response.writeHead(Object.hasOwn(replies, path) ? 200 : 404, {
      'Content-Type': 'application/json'
    })
    response.end(JSON.stringify(replies[path] ?? {}))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    if (!address || typeof address === 'string') {
      throw new Error('GitLab API fixture is not listening')
    }
    const project = {
      instanceUrl: `http://127.0.0.1:${address.port}`,
      projectId: 42,
      botUserId: 1,
      token: 'fixture'
    }
    const signal = AbortSignal.timeout(5_000)
    const snapshot = await readGitLabIssueSnapshot(
      project,
      { kind: 'note', issueIid: 1, noteId: 85 },
      signal
    )
    expect(snapshot.context?.candidates.map(({ iid }) => iid)).toEqual([5])
    expect(snapshot.context?.notes.map(({ id }) => id)).toContain(85)
    expect(snapshot.context?.notes).toHaveLength(15)
    expect(snapshot.coverage?.notesOmitted).toBe(true)
    expect(
      await readGitLabIssueSnapshot(project, { kind: 'issue', issueIid: 2, action: 'open' }, signal)
    ).toEqual({ skipped: 'manual_policy' })
    expect(
      await readGitLabIssueSnapshot(project, { kind: 'note', issueIid: 1, noteId: 71 }, signal)
    ).toEqual({ skipped: 'note_not_visible' })
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
