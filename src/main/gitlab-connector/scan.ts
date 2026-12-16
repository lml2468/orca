import { randomUUID } from 'node:crypto'
import type { GitLabApi } from './api'
import type { GitLabDelivery, GitLabTask } from './state'

export function matchesTarget(target: string, targets: readonly string[]) {
  return (
    !targets.length ||
    targets.some((t) => (t.endsWith('*') ? target.startsWith(t.slice(0, -1)) : t === target))
  )
}

export async function scan(
  c: GitLabTask,
  ctx: { api: GitLabApi; save: () => Promise<void>; current: () => void },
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
  const pending = new Map<string, GitLabDelivery>()
  for (const delivery of c.queue) {
    if (delivery.kind === 'issue' ? c.settings.issues : c.settings.reviews) {
      pending.set(`${delivery.kind}:${delivery.iid}`, delivery)
    }
  }

  for (const item of issues) {
    const key = `issue:${item.iid}`
    if (
      item.project_id !== p ||
      item.confidential ||
      item.author?.id === c.userId ||
      (item.issue_type && item.issue_type !== 'issue') ||
      item.state !== 'opened' ||
      Date.parse(item.created_at) < c.since ||
      c.deliveredIssues[item.iid]
    ) {
      pending.delete(key)
    } else if (!pending.has(key)) {
      pending.set(key, { id: randomUUID(), kind: 'issue', iid: item.iid, attempts: 0, retryAt: 0 })
    }
  }
  const observedMRs = new Set<number>()
  for (const m of mrs) {
    if (m.project_id !== p) {
      continue
    }
    observedMRs.add(m.iid)
    const key = `mr:${m.iid}`
    const prev = c.observedMRs[m.iid]
    const eligible =
      m.source_project_id === p &&
      m.target_project_id === p &&
      m.state === 'opened' &&
      m.author?.id !== c.userId &&
      !m.draft &&
      matchesTarget(m.target_branch, c.settings.targets)
    const beforeActivation =
      (!prev || !c.cursor) &&
      Date.parse(m.created_at) < c.since &&
      Date.parse(m.updated_at) < c.since
    c.observedMRs[m.iid] = { head: m.sha, target: m.target_branch, draft: !eligible }
    if (!eligible || !m.sha || beforeActivation) {
      pending.delete(key)
      continue
    }
    if (!prev || prev.draft || prev.head !== m.sha || prev.target !== m.target_branch) {
      pending.set(key, {
        id: randomUUID(),
        kind: 'mr',
        iid: m.iid,
        head: m.sha,
        target: m.target_branch,
        attempts: 0,
        retryAt: 0
      })
    }
  }
  if (full && c.settings.reviews) {
    for (const [key, delivery] of pending) {
      if (delivery.kind === 'mr' && !observedMRs.has(delivery.iid)) {
        pending.delete(key)
      }
    }
    c.lastFull = until
  }
  c.queue = [...pending.values()]
  c.cursor = until
  c.error = null
  c.backoff = 0
  await ctx.save()
}
