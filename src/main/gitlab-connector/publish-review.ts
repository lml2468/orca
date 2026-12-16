import type { RunContext } from './poller'
import type { GitLabTask, Job } from './state'
import { reviewPosition, type ReviewPosition } from './review-api'
import { GitLabError, RejectedWrite } from './api'
import { UncertainPost } from './publish'

type ReviewNote = { body: string; position?: ReviewPosition }

function reviewNotes(task: GitLabTask, job: Job): ReviewNote[] {
  const prepared = job.prepared
  if (!prepared?.result.reviewNotes) {
    throw new UncertainPost('The pending review needs a fresh diff before publishing.')
  }
  const mark = (id: string) =>
    `<!-- orca-gitlab-${task.projectId}-mr-${job.iid}-${prepared.version}-${id} -->`
  return [
    { body: `${prepared.result.body}\n\n${mark('summary')}` },
    ...prepared.result.reviewNotes.map(({ id, body, position }) => ({
      body: `${body}\n\n${mark(id)}`,
      position
    }))
  ]
}

function samePosition(
  stored: Record<string, unknown> | null | undefined,
  expected?: ReviewPosition
) {
  if (!expected) {
    return (
      !stored ||
      Object.keys(stored).length === 0 ||
      (stored.position_type === 'text' &&
        [
          'base_sha',
          'start_sha',
          'head_sha',
          'old_path',
          'new_path',
          'old_line',
          'new_line',
          'line_range'
        ].every((key) => stored[key] == null))
    )
  }
  const actual = reviewPosition.safeParse(stored).data
  return (
    actual?.base_sha === expected.base_sha &&
    actual.start_sha === expected.start_sha &&
    actual.head_sha === expected.head_sha &&
    actual.old_path === expected.old_path &&
    actual.new_path === expected.new_path &&
    actual.new_line === expected.new_line &&
    (actual.old_line ?? null) === (expected.old_line ?? null)
  )
}

export async function confirmReview(task: GitLabTask, job: Job, ctx: RunContext) {
  const expected = reviewNotes(task, job)
  const review = ctx.api.review(task.projectId, job.iid)
  const author = task.writerId ?? task.userId
  const published = await review.discussions()
  if (
    !expected.every(
      (note) =>
        published.filter(
          (post) =>
            post.author.id === author &&
            post.body === note.body &&
            samePosition(post.position, note.position)
        ).length === 1
    )
  ) {
    return false
  }
  const drafts = await review.drafts()
  if (drafts.some((draft) => expected.some((note) => note.body === draft.note))) {
    return false
  }
  const outcome = job.prepared?.result.reviewOutcome ?? 'comment'
  if (outcome === 'approve') {
    const head = job.prepared?.head
    const approvals = await review.approvals()
    const mr = await ctx.api.mr(task.projectId, job.iid)
    return Boolean(head && mr.sha === head && approvals.some((entry) => entry.user.id === author))
  }
  const reviewer = (await review.reviewers()).find((entry) => entry.user.id === author)
  if (outcome === 'request_changes') {
    return reviewer?.state === 'requested_changes'
  }
  return !reviewer || reviewer.state === 'reviewed' || reviewer.state === 'approved'
}

export async function discardReviewDrafts(task: GitLabTask, job: Job, ctx: RunContext) {
  const prepared = job.prepared
  if (!prepared?.draftStarted) {
    return
  }
  if (prepared.reviewSubmitting) {
    throw new UncertainPost('Verify the previous GitLab review before reviewing a new diff.')
  }
  const expected = reviewNotes(task, job)
  const review = ctx.api.review(task.projectId, job.iid)
  const author = task.writerId ?? task.userId
  const drafts = await review.drafts()
  if (
    prepared.draftPending &&
    !drafts.some((draft) => draft.author_id === author && draft.note === prepared.draftPending)
  ) {
    throw new UncertainPost('Could not reconcile the last GitLab review draft.')
  }
  if (prepared.draftPending) {
    delete prepared.draftPending
    await ctx.save()
  }
  for (const draft of drafts) {
    if (
      draft.author_id === author &&
      expected.some(
        (note) => draft.note === note.body && samePosition(draft.position, note.position)
      )
    ) {
      await ctx.save()
      ctx.current()
      await review.delete(draft.id)
    }
  }
  delete prepared.draftStarted
  delete prepared.draftPending
}

export async function publishReview(
  task: GitLabTask,
  job: Job,
  ctx: RunContext,
  fresh: () => Promise<boolean>
) {
  const prepared = job.prepared
  if (!prepared) {
    throw new UncertainPost('The GitLab review has no prepared analysis.')
  }
  const review = ctx.api.review(task.projectId, job.iid)
  const expected = reviewNotes(task, job)
  const outcome = prepared.result.reviewOutcome ?? 'comment'
  const author = task.writerId ?? task.userId
  if (!(await fresh())) {
    await discardReviewDrafts(task, job, ctx)
    return false
  }
  await ctx.api.check({ ...task, userId: author })
  if (outcome === 'approve' && !prepared.head) {
    throw new GitLabError('The approval requires the reviewed GitLab head SHA.')
  }
  if (
    outcome === 'request_changes' &&
    !(await review.reviewers()).some((entry) => entry.user.id === author)
  ) {
    throw new GitLabError(
      'GitLab records Request changes for assigned reviewers. Assign this Bot in GitLab.'
    )
  }
  const matches = (draft: Awaited<ReturnType<typeof review.drafts>>[number], note: ReviewNote) =>
    draft.author_id === author &&
    draft.note === note.body &&
    samePosition(draft.position, note.position)
  const drafts = await review.drafts()
  if (drafts.some((draft) => !expected.some((note) => matches(draft, note)))) {
    throw new UncertainPost(
      'GitLab has other pending review comments for this Bot. Check them before publishing.'
    )
  }
  for (const note of expected) {
    const found = drafts.filter((draft) => matches(draft, note))
    if (found.length > 1 || (!found.length && prepared.draftPending === note.body)) {
      throw new UncertainPost(
        'Could not confirm the GitLab review draft. Check GitLab before retrying.'
      )
    }
    if (!found.length) {
      prepared.draftStarted = true
      prepared.draftPending = note.body
      await ctx.save()
      ctx.current()
      let saved
      try {
        saved = await review.create(note.body, note.position)
      } catch (error) {
        if (error instanceof RejectedWrite) {
          delete prepared.draftPending
        }
        throw error
      }
      if (!matches(saved, note)) {
        throw new UncertainPost('GitLab returned a different review draft.')
      }
    }
    if (prepared.draftPending === note.body) {
      delete prepared.draftPending
      await ctx.save()
    }
  }
  if (!(await fresh())) {
    await discardReviewDrafts(task, job, ctx)
    return false
  }
  const ready = await review.drafts()
  if (
    ready.length !== expected.length ||
    !expected.every((note) => ready.filter((draft) => matches(draft, note)).length === 1)
  ) {
    throw new UncertainPost('GitLab review drafts changed before submission.')
  }
  prepared.reviewSubmitting = true
  await ctx.save()
  ctx.current()
  try {
    await review.submit(outcome, prepared.head)
  } catch (error) {
    if (
      error instanceof RejectedWrite &&
      ([401, 403, 429].includes(error.status ?? 0) ||
        (outcome === 'approve' && error.status === 409))
    ) {
      delete prepared.reviewSubmitting
      throw error
    }
    throw new UncertainPost('Could not confirm the GitLab review submission.')
  }
  if (!(await confirmReview(task, job, ctx))) {
    throw new UncertainPost('Could not verify the selected outcome of the submitted GitLab review.')
  }
  return true
}
