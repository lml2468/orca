import { randomUUID } from 'node:crypto'
import { checkPost, publish, UncertainPost } from './publish'
import type { Binding, Job } from './state'
import type { GitLabJobKind, GitLabJobLog } from '../../shared/bots/gitlab-connector'
import {
  humanDecisions,
  InvalidAnalysis,
  reviewMR,
  sourceVersion,
  triageIssue,
  type GitLabAnalyze,
  type GitLabResult
} from './analysis'
import { errorText, GitLabError, type GitLabApi, type GitLabMR } from './api'

function checkTarget(m: GitLabMR, c: Binding) {
  const targets = c.settings.targets
  return (
    m.project_id === c.projectId &&
    m.source_project_id === c.projectId &&
    m.target_project_id === c.projectId &&
    m.state === 'opened' &&
    m.author?.id !== c.userId &&
    !m.draft &&
    (!targets.length ||
      targets.some((t) =>
        t.endsWith('*') ? m.target_branch.startsWith(t.slice(0, -1)) : t === m.target_branch
      ))
  )
}

function enqueue(c: Binding, kind: GitLabJobKind, iid: number) {
  if (!c.queue.some((j) => j.kind === kind && j.iid === iid)) {
    c.queue.push({ kind, iid, attempts: 0, retryAt: 0 })
  }
}
function record(
  c: Binding,
  j: Job,
  state: GitLabJobLog['state'],
  detail: string,
  version?: string
) {
  c.history.unshift({
    id: randomUUID(),
    at: Date.now(),
    iid: j.iid,
    kind: j.kind,
    state,
    detail: detail.slice(0, 3000),
    version
  })
  c.history.length = Math.min(20, c.history.length)
}
export type RunContext = {
  api: GitLabApi
  analyze: GitLabAnalyze
  signal: AbortSignal
  save: () => void
  current: () => void
}

export async function scan(c: Binding, ctx: RunContext, until: number) {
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
      item.author?.id === c.userId ||
      (item.issue_type && item.issue_type !== 'issue') ||
      item.state !== 'opened' ||
      Date.parse(item.created_at) < c.since ||
      c.triaged[item.iid]
    ) {
      continue
    }
    enqueue(c, 'issue', item.iid)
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
  ctx.save()
}

type Input = {
  version: string
  head?: string
  decisions?: string
  generate: () => Promise<GitLabResult>
}
async function readInput(c: Binding, j: Job, ctx: RunContext): Promise<Input | null> {
  const { api, signal, analyze } = ctx
  const p = c.projectId
  if (j.kind === 'issue') {
    const issue = await api.issue(p, j.iid)
    if (
      issue.project_id !== p ||
      issue.iid !== j.iid ||
      issue.confidential ||
      issue.author?.id === c.userId ||
      (issue.issue_type !== undefined && issue.issue_type !== 'issue') ||
      issue.state !== 'opened' ||
      !c.settings.issues ||
      c.triaged[j.iid]
    ) {
      return null
    }
    return {
      version: sourceVersion(issue),
      decisions: humanDecisions(issue),
      generate: () => triageIssue(issue, c.settings.labels, analyze, signal)
    }
  }
  const m = await api.mr(p, j.iid)
  if (!c.settings.reviews || m.iid !== j.iid || !checkTarget(m, c)) {
    return null
  }
  if (!m.sha || m.sha !== m.diff_refs?.head_sha) {
    throw new GitLabError('Waiting for the current GitLab diff.')
  }
  return {
    version: sourceVersion(m),
    head: m.sha,
    generate: async () => {
      const version = await api.diff(p, j.iid, m)
      ctx.current()
      const project = `${c.baseUrl}/${c.project.split('/').map(encodeURIComponent).join('/')}`
      return reviewMR(m, version, project, c.reviews[j.iid].findings ?? [], analyze, signal)
    }
  }
}

class DecisionChanged extends GitLabError {}
export async function processNext(c: Binding, ctx: RunContext): Promise<boolean> {
  const index = c.queue.findIndex((j) => j.retryAt <= Date.now())
  if (index === -1) {
    return false
  }
  const job = c.queue[index]
  const postpone = (wait: number) => {
    job.retryAt = Date.now() + wait
    c.queue.push(...c.queue.splice(index, 1))
  }
  try {
    ctx.current()
    if (job.prepared?.posting && (await checkPost(c, job, ctx)).confirmed) {
      if (job.kind === 'mr') {
        c.reviews[job.iid].done = job.prepared.version
        c.reviews[job.iid].findings = job.prepared.result.findings
      } else {
        c.triaged[job.iid] = true
      }
      record(c, job, 'published', job.prepared.result.body)
      c.queue.splice(index, 1)
      if (job.kind === 'mr') {
        enqueue(c, 'mr', job.iid)
      }
      ctx.save()
      return true
    }
    const input = await readInput(c, job, ctx)
    ctx.current()
    const track = job.kind === 'mr' ? c.reviews[job.iid] : undefined
    if (!input || track?.done === input.version) {
      c.queue.splice(index, 1)
      if (!input) {
        record(c, job, 'skipped', 'Closed, draft or outside the current rules.')
      }
    } else {
      if (job.prepared && job.prepared.version !== input.version) {
        delete job.prepared
      }
      if (!job.prepared) {
        const result = await input.generate()
        ctx.current()
        job.prepared = { version: input.version, decisions: input.decisions, result }
        ctx.save()
      }
      const currentVersion = async () => {
        const latest = await readInput(c, job, ctx)
        if (latest && latest.decisions !== job.prepared?.decisions) {
          throw new DecisionChanged(
            'Issue labels or assignees changed. Kept the current assignment and labels.'
          )
        }
        return latest?.version === input.version
      }
      const fresh = c.settings.publish
        ? await publish(c, job, ctx, currentVersion)
        : await currentVersion()
      ctx.current()
      if (!fresh) {
        record(c, job, 'skipped', 'Superseded during analysis.', input.head)
        delete job.prepared
        postpone(0)
      } else {
        if (track) {
          track.done = input.version
          track.findings = job.prepared.result.findings
        } else {
          c.triaged[job.iid] = true
        }
        const { body, labels } = job.prepared.result
        record(
          c,
          job,
          c.settings.publish ? 'published' : 'preview',
          body + (labels.length ? `\nLabels · ${labels.join(', ')}` : ''),
          input.head
        )
        c.queue.splice(index, 1)
      }
    }
  } catch (error) {
    ctx.current()
    if (error instanceof DecisionChanged) {
      c.queue.splice(index, 1)
      c.triaged[job.iid] = true
      record(c, job, 'skipped', error.message)
      ctx.save()
      return true
    }
    const uncertain = error instanceof UncertainPost
    job.failure = errorText(error)
    job.attempts++
    const delay = error instanceof GitLabError ? error.retryAfter : undefined
    if (delay) {
      c.backoff = Date.now() + delay
    }
    postpone(
      uncertain
        ? 30 * 60 * 1000
        : Math.max(delay ?? 0, Math.min(900000, 60000 * 2 ** Math.min(job.attempts - 1, 4)))
    )
    if (error instanceof InvalidAnalysis && job.attempts >= 3) {
      job.retryAt = Number.MAX_SAFE_INTEGER
      job.failure += ' Use Sync now to retry.'
    }
    record(c, job, uncertain ? 'uncertain' : 'failed', job.failure)
  }
  ctx.save()
  return true
}
