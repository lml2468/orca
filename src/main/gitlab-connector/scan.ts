import type { GitLabTask } from './state'
import { commentVersion, issueComments } from './analysis'
import { GitLabError } from './api'
import { checkTarget, enqueue, type RunContext } from './poller'

export async function scan(
  c: GitLabTask,
  ctx: Pick<RunContext, 'api' | 'save' | 'current'>,
  until: number
) {
  const { api } = ctx
  await api.check(c)
  const p = c.projectId
  const from = Math.max(c.since, (c.cursor ?? c.since) - 120000)
  const window = {
    state: 'all',
    scope: 'all',
    order_by: 'updated_at',
    sort: 'asc',
    updated_after: new Date(from).toISOString(),
    updated_before: new Date(until).toISOString()
  }
  const full = !c.cursor || until - c.lastFull >= 30 * 60 * 1000
  const issues = c.settings.issues ? await api.issues(p, window) : []
  const mrs = c.settings.reviews
    ? await api.mrs(p, full ? { scope: 'all', state: 'opened' } : window)
    : []
  ctx.current()
  for (const item of issues) {
    if (
      item.project_id !== p ||
      item.confidential ||
      item.author?.id === (c.writerId ?? c.userId) ||
      (item.issue_type && item.issue_type !== 'issue') ||
      item.state !== 'opened' ||
      (Date.parse(item.created_at) < c.since && !c.issues[item.iid]) ||
      (c.triaged[item.iid] && !c.issues[item.iid])
    ) {
      continue
    }
    enqueue(c, 'issue', item.iid)
  }
  if (c.settings.issues && c.cursor !== null) {
    const due = Object.entries(c.issues)
      .filter(
        ([iid, issue]) =>
          issue.waiting && !c.queue.some((j) => j.kind === 'issue' && j.iid === Number(iid))
      )
      .sort(([, a], [, b]) => (a.checkedAt ?? 0) - (b.checkedAt ?? 0))
      .slice(0, 8)
    for (const [iid, issue] of due) {
      try {
        const comments = issueComments(
          await api.notes(p, 'issue', Number(iid)).list(),
          c.writerId ?? c.userId
        )
        ctx.current()
        issue.checkedAt = until
        if (commentVersion(comments) !== issue.notes) {
          enqueue(c, 'issue', Number(iid))
        }
      } catch (error) {
        if (!(error instanceof GitLabError) || error.status !== 404) {
          throw error
        }
        issue.waiting = false
      }
    }
  }
  for (const m of mrs) {
    if (m.project_id !== p) {
      continue
    }
    const prev = c.reviews[m.iid]
    const eligible = checkTarget(m, c)
    const beforeActivation =
      (!prev || !c.cursor) &&
      Date.parse(m.created_at) < c.since &&
      Date.parse(m.updated_at) < c.since
    c.reviews[m.iid] = {
      ...prev,
      updated: m.updated_at,
      head: m.sha,
      target: m.target_branch,
      draft: !eligible
    }
    if (m.state !== 'opened') {
      delete c.reviews[m.iid].findings
    }
    if (!eligible || beforeActivation) {
      continue
    }
    if (
      !prev ||
      prev.draft ||
      prev.head !== m.sha ||
      prev.target !== m.target_branch ||
      (prev.done && prev.updated !== m.updated_at)
    ) {
      const pending = c.queue.find((j) => j.kind === 'mr' && j.iid === m.iid)
      if (pending && (prev?.head !== m.sha || prev.target !== m.target_branch)) {
        pending.retryAt = 0
        pending.attempts = 0
      }
      enqueue(c, 'mr', m.iid)
    }
  }
  if (full) {
    c.lastFull = until
  }
  c.cursor = until
  c.error = null
  c.backoff = 0
  await ctx.save()
}
