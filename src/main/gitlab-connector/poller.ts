import { randomUUID } from 'node:crypto'
import { checkPost, publish, UncertainPost } from './publish'
import { confirmReview, discardReviewDrafts, publishReview } from './publish-review'
import type { GitLabTask, Job } from './state'
import type { GitLabJobKind, GitLabJobLog } from '../../shared/bots/gitlab-connector'
import {
  commentVersion,
  humanDecisions,
  issueComments,
  InvalidAnalysis,
  reviewMR,
  sourceVersion,
  triageIssue,
  type GitLabAnalyze,
  type GitLabResult
} from './analysis'
import { errorText, GitLabError, type GitLabApi, type GitLabMR } from './api'

export function checkTarget(m: GitLabMR, c: GitLabTask) {
  const targets = c.settings.targets
  return (
    m.project_id === c.projectId &&
    m.source_project_id === c.projectId &&
    m.target_project_id === c.projectId &&
    m.state === 'opened' &&
    m.author?.id !== (c.writerId ?? c.userId) &&
    !m.draft &&
    (!targets.length ||
      targets.some((t) =>
        t.endsWith('*') ? m.target_branch.startsWith(t.slice(0, -1)) : t === m.target_branch
      ))
  )
}

export function enqueue(c: GitLabTask, kind: GitLabJobKind, iid: number) {
  if (!c.queue.some((j) => j.kind === kind && j.iid === iid)) {
    c.queue.push({ kind, iid, attempts: 0, retryAt: 0 })
  }
}
function record(
  c: GitLabTask,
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
  save: () => void | Promise<void>
  current: () => void
}

type Input = {
  version: string
  head?: string
  decisions?: string
  labelsExpected?: (labels: string[]) => string
  notes?: string
  generate: () => Promise<GitLabResult>
}
async function readInput(c: GitLabTask, j: Job, ctx: RunContext): Promise<Input | null> {
  const { api, signal, analyze } = ctx
  const p = c.projectId
  if (j.kind === 'issue') {
    const issue = await api.issue(p, j.iid)
    if (
      issue.project_id !== p ||
      issue.iid !== j.iid ||
      issue.confidential ||
      issue.author?.id === (c.writerId ?? c.userId) ||
      (issue.issue_type !== undefined && issue.issue_type !== 'issue') ||
      issue.state !== 'opened' ||
      !c.settings.issues
    ) {
      return null
    }
    const comments = issueComments(
      await api.notes(p, 'issue', j.iid).list(),
      c.writerId ?? c.userId
    )
    const notes = commentVersion(comments)
    return {
      version: `${sourceVersion(issue)}:${notes}`,
      decisions: humanDecisions(issue),
      labelsExpected: (labels) =>
        humanDecisions({ ...issue, labels: [...new Set([...issue.labels, ...labels])] }),
      notes,
      generate: () => triageIssue(issue, c.settings.labels, analyze, signal, comments)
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

function finishIssue(c: GitLabTask, job: Job) {
  const prepared = job.prepared
  if (prepared) {
    c.issues[job.iid] = {
      ...c.issues[job.iid],
      done: prepared.version,
      notes: prepared.notes,
      waiting: Boolean(prepared.result.waiting),
      checkedAt: Date.now()
    }
  }
}

class DecisionChanged extends GitLabError {}
export async function processNext(c: GitLabTask, ctx: RunContext): Promise<boolean> {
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
    const prepared = job.prepared
    if (prepared?.reviewSubmitting && !(await confirmReview(c, job, ctx))) {
      throw new UncertainPost('Check the pending GitLab review before retrying.')
    }
    if (
      prepared &&
      (prepared.reviewSubmitting || (prepared.posting && (await checkPost(c, job, ctx)).confirmed))
    ) {
      if (job.kind === 'mr') {
        c.reviews[job.iid].done = prepared.version
        c.reviews[job.iid].findings = prepared.result.findings
      } else {
        finishIssue(c, job)
      }
      record(c, job, 'published', prepared.result.body)
      c.queue.splice(index, 1)
      if (job.kind === 'mr') {
        enqueue(c, 'mr', job.iid)
      }
      await ctx.save()
      return true
    }
    const input = await readInput(c, job, ctx)
    ctx.current()
    const track = job.kind === 'mr' ? c.reviews[job.iid] : c.issues[job.iid]
    if (job.kind === 'issue' && !input && track) {
      c.issues[job.iid].waiting = false
    }
    if (!input || track?.done === input.version) {
      await discardReviewDrafts(c, job, ctx)
      c.queue.splice(index, 1)
      if (!input) {
        record(c, job, 'skipped', 'Closed, draft or outside the current rules.')
      }
    } else {
      if (job.prepared?.posting && job.prepared.version !== input.version) {
        throw new UncertainPost(
          'Check the pending GitLab comment before retrying with new evidence.'
        )
      }
      if (
        job.prepared &&
        (job.prepared.version !== input.version ||
          (job.kind === 'mr' && !job.prepared.result.reviewNotes && !job.prepared.posting))
      ) {
        await discardReviewDrafts(c, job, ctx)
        delete job.prepared
      }
      if (!job.prepared) {
        const result = await input.generate()
        ctx.current()
        job.prepared = {
          version: input.version,
          head: input.head,
          notes: input.notes,
          decisions: input.decisions,
          result
        }
        await ctx.save()
      }
      const currentVersion = async () => {
        const latest = await readInput(c, job, ctx)
        const prepared = job.prepared
        if (latest && prepared?.labelsExpected && latest.decisions === prepared.labelsExpected) {
          prepared.decisions = latest.decisions
          prepared.labelsApplied = true
          delete prepared.labelsExpected
          await ctx.save()
        }
        if (latest && latest.decisions !== prepared?.decisions) {
          throw new DecisionChanged(
            'Issue labels or assignees changed. Kept the current assignment and labels.'
          )
        }
        return latest?.version === input.version
      }
      const fresh = c.settings.publish
        ? job.kind === 'mr' && !job.prepared.posting
          ? await publishReview(c, job, ctx, currentVersion)
          : await publish(c, job, ctx, currentVersion, input.labelsExpected)
        : await currentVersion()
      ctx.current()
      if (!fresh) {
        record(c, job, 'skipped', 'Superseded during analysis.', input.head)
        delete job.prepared
        postpone(0)
      } else {
        if (job.kind === 'issue') {
          finishIssue(c, job)
        } else {
          c.reviews[job.iid].done = input.version
          c.reviews[job.iid].findings = job.prepared.result.findings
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
      if (job.kind === 'issue' && job.prepared) {
        finishIssue(c, job)
      }
      record(c, job, 'skipped', error.message)
      await ctx.save()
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
  await ctx.save()
  return true
}
