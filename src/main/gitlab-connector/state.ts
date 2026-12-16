import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { z } from 'zod'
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
        result: z.object({ body: text, labels: z.array(text), findings }),
        version: text,
        posting: z.literal(true).optional(),
        labelsApplied: z.literal(true).optional(),
        decisions: text.optional()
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
    triaged: z.record(key, z.literal(true))
  })
})

export type Binding = z.infer<typeof bindingSchema>
export type Job = Binding['queue'][number]
