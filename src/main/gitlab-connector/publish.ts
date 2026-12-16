import type { Binding, Job } from './state'
import type { RunContext } from './poller'
import { GitLabError, RejectedWrite } from './api'
import { digest, marker, humanDecisions } from './analysis'
export class UncertainPost extends GitLabError {}
export async function checkPost(c: Binding, j: Job, ctx: RunContext) {
  const { api } = ctx
  const prepared = j.prepared
  if (!prepared) {
    throw new GitLabError('Missing analysis.')
  }
  const { result } = prepared
  const p = c.projectId
  const track = j.kind === 'mr' ? c.reviews[j.iid] : undefined
  const notes = api.notes(p, j.kind, j.iid)
  const tag = marker(p, j.kind, j.iid)
  const body = `${result.body}\n\n${tag}`
  const existing = (await notes.list()).filter(
    (n) => n.author.id === c.userId && n.body.endsWith(tag)
  )
  const found = existing[0]
  if (existing.length > 1 || (track?.noteId && track.noteId !== found?.id)) {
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

export async function publish(c: Binding, j: Job, ctx: RunContext, fresh: () => Promise<boolean>) {
  const { api } = ctx
  const { found, notes, body, track, confirmed } = await checkPost(c, j, ctx)
  if (confirmed) {
    return true
  }
  const prepared = j.prepared
  if (!prepared) {
    throw new GitLabError('Missing analysis.')
  }
  const { result } = prepared
  const p = c.projectId
  await api.check(c)
  const allowed = result.labels.length ? await api.labels(p) : []
  if (!(await fresh())) {
    return false
  }
  ctx.current()
  if (j.kind === 'issue' && !prepared.labelsApplied && result.labels.length && !found) {
    const labels = result.labels.filter(
      (l) => allowed.includes(l) && c.settings.labels.includes(l) && !l.includes('::')
    )
    if (labels.length) {
      const updated = await api.addLabels(p, j.iid, labels)
      prepared.labelsApplied = true
      prepared.decisions = humanDecisions(updated)
      ctx.save()
    }
    if (!(await fresh())) {
      return false
    }
  }
  ctx.current()
  let saved = found
  if (found?.body !== body) {
    prepared.posting = true
    ctx.save()
    try {
      saved = await notes.post(body, found?.id)
    } catch (error) {
      if (error instanceof RejectedWrite) {
        delete prepared.posting
      }
      throw error
    }
  }
  if (saved.author.id !== c.userId || saved.body !== body) {
    throw new UncertainPost('GitLab returned a different note. Check the original before retrying.')
  }
  if (track) {
    track.noteId = saved.id
    track.lastBody = digest(saved.body)
  }
  return true
}
