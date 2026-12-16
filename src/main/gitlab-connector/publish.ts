import type { GitLabTask, Job } from './state'
import type { RunContext } from './poller'
import { GitLabError, RejectedWrite } from './api'
import { digest, marker, humanDecisions } from './analysis'
export class UncertainPost extends GitLabError {}
export async function checkPost(c: GitLabTask, j: Job, ctx: RunContext) {
  const { api } = ctx
  const prepared = j.prepared
  if (!prepared) {
    throw new GitLabError('Missing analysis.')
  }
  const { result } = prepared
  const p = c.projectId
  const track = j.kind === 'mr' ? c.reviews[j.iid] : (c.issues[j.iid] ??= {})
  const writerId = c.writerId ?? c.userId
  const notes = api.notes(p, j.kind, j.iid)
  const tag = marker(p, j.kind, j.iid)
  const body = `${result.body}\n\n${tag}`
  const existing = (await notes.list()).filter((n) => n.body.endsWith(tag))
  const found = existing.at(0)
  if (
    existing.length > 1 ||
    (found && found.author.id !== writerId) ||
    (track?.noteId && track.noteId !== found?.id)
  ) {
    throw new UncertainPost('The original bot note changed. Check GitLab before retrying.')
  }
  if (prepared.posting && found?.body !== body && !track?.noteId) {
    throw new UncertainPost('Could not confirm the last post. Check GitLab before retrying.')
  }
  if (
    found &&
    found.body !== body &&
    (!track || !track.lastBody || digest(found.body) !== track.lastBody)
  ) {
    throw new UncertainPost('A previous note differs. Check GitLab before retrying.')
  }
  if (found?.body === body && track) {
    track.noteId = found.id
    track.lastBody = digest(found.body)
  }
  return { found, notes, body, track, confirmed: found?.body === body }
}

export async function publish(
  c: GitLabTask,
  j: Job,
  ctx: RunContext,
  fresh: () => Promise<boolean>,
  labelsExpected?: (labels: string[]) => string
) {
  const { api } = ctx
  const { found, notes, body, track } = await checkPost(c, j, ctx)
  const prepared = j.prepared
  if (!prepared) {
    throw new GitLabError('Missing analysis.')
  }
  const { result } = prepared
  const p = c.projectId
  await api.check({ ...c, userId: c.writerId ?? c.userId })
  const allowed = result.labels.length ? await api.labels(p) : []
  if (!(await fresh())) {
    return false
  }
  ctx.current()
  if (j.kind === 'issue' && !prepared.labelsApplied && result.labels.length) {
    const labels = result.labels.filter(
      (l) => allowed.includes(l) && c.settings.labels.includes(l) && !l.includes('::')
    )
    if (labels.length) {
      prepared.labelsExpected = labelsExpected?.(labels)
      await ctx.save()
      ctx.current()
      await api.addLabels(p, j.iid, labels)
      const updated = await api.issue(p, j.iid)
      if (!labels.every((label) => updated.labels.includes(label))) {
        throw new UncertainPost('Could not confirm the issue labels in GitLab.')
      }
      if (prepared.labelsExpected && humanDecisions(updated) !== prepared.labelsExpected) {
        throw new UncertainPost('Issue labels or assignees changed during publication.')
      }
      prepared.labelsApplied = true
      prepared.decisions = humanDecisions(updated)
      delete prepared.labelsExpected
      await ctx.save()
    }
    if (!(await fresh())) {
      return false
    }
  }
  ctx.current()
  let saved = found
  if (found?.body !== body) {
    prepared.posting = true
    await ctx.save()
    ctx.current()
    try {
      const posted = await notes.post(body, found?.id)
      saved = (await notes.list()).find((note) => note.id === posted.id)
    } catch (error) {
      if (error instanceof RejectedWrite) {
        delete prepared.posting
      }
      throw error
    }
  }
  if (saved?.author.id !== (c.writerId ?? c.userId) || saved.body !== body) {
    throw new UncertainPost('GitLab returned a different note. Check the original before retrying.')
  }
  if (track) {
    track.noteId = saved.id
    track.lastBody = digest(saved.body)
  }
  return true
}
