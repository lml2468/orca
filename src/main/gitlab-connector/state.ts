import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { z } from 'zod'
import { inlineReviewNote, reviewOutcome } from './review-api'
import { GitLabBotSettings } from '../../shared/bots/gitlab-connector'

export const bindingSchema = lazyZodSchema(() => {
  const id = z.number().int().positive()
  const key = z.string().regex(/^[1-9]\d*$/)
  const timestamp = z.number().int().nonnegative()
  const text = z.string().min(1)
  const kind = z.enum(['issue', 'mr'])
  const findings = z
    .array(z.object({ id: text, path: text, impact: text }))
    .max(12)
    .optional()
  const job = z.object({
    kind,
    iid: id,
    attempts: z.number().int().nonnegative(),
    failure: text.optional(),
    retryAt: timestamp,
    prepared: z
      .object({
        result: z.object({
          body: text,
          labels: z.array(text),
          findings,
          reviewNotes: z.array(inlineReviewNote).max(12).optional(),
          reviewOutcome: reviewOutcome.optional(),
          waiting: z.boolean().optional()
        }),
        version: text,
        head: text.optional(),
        posting: z.literal(true).optional(),
        reviewSubmitting: z.literal(true).optional(),
        draftPending: text.optional(),
        draftStarted: z.literal(true).optional(),
        labelsApplied: z.literal(true).optional(),
        decisions: text.optional(),
        labelsExpected: text.optional(),
        notes: text.optional()
      })
      .optional()
  })
  const review = z.object({
    updated: text,
    findings,
    head: text.nullable(),
    target: text,
    draft: z.boolean(),
    done: text.optional(),
    noteId: id.optional(),
    lastBody: text.optional()
  })
  const log = z.object({
    id: text,
    kind,
    iid: id,
    at: timestamp,
    version: text.optional(),
    state: z.enum(['preview', 'published', 'skipped', 'failed', 'uncertain']),
    detail: text
  })
  return z.object({
    id: text,
    botId: text,
    token: text,
    baseUrl: text,
    username: text,
    userId: id,
    writerId: id.optional(),
    projectId: id,
    project: text,
    settings: GitLabBotSettings,
    paused: z.boolean(),
    since: timestamp,
    cursor: timestamp.nullable(),
    lastFull: timestamp,
    history: z.array(log).max(20),
    error: text.nullable(),
    backoff: timestamp,
    queue: z.array(job),
    reviews: z.record(key, review),
    triaged: z.record(key, z.literal(true)),
    issues: z
      .record(
        key,
        z.object({
          done: text.optional(),
          notes: text.optional(),
          waiting: z.boolean().optional(),
          checkedAt: timestamp.optional(),
          noteId: id.optional(),
          lastBody: text.optional()
        })
      )
      .default({})
  })
})

export type Binding = z.infer<typeof bindingSchema>
export const gitLabTaskSchema = lazyZodSchema(() => bindingSchema.omit({ token: true }))
export type GitLabTask = z.infer<typeof gitLabTaskSchema>
export type Job = Binding['queue'][number]

export function existingWriterId(binding: Binding) {
  if (binding.writerId !== undefined) {
    return binding.writerId
  }
  const wrote =
    binding.history.some((entry) => entry.state === 'published' || entry.state === 'uncertain') ||
    binding.queue.some((job) => job.prepared?.posting || job.prepared?.labelsApplied) ||
    Object.values(binding.reviews).some((review) => review.noteId)
  return wrote ? binding.userId : undefined
}
