import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { GitLabBotSettings } from '../../shared/bots/gitlab-connector'

export const bindingSchema = lazyZodSchema(() => {
  const id = z.number().int().positive()
  const key = z.string().regex(/^[1-9]\d*$/)
  const timestamp = z.number().int().nonnegative()
  const text = z.string().min(1)
  const kind = z.enum(['issue', 'mr'])
  const job = z.object({
    id: text.optional(),
    kind,
    iid: id,
    head: text.optional(),
    target: text.optional(),
    attempts: z.number().int().nonnegative(),
    failure: text.optional(),
    retryAt: timestamp,
    direct: z.unknown().optional(),
    prepared: z.unknown().optional()
  })
  const review = z.object({
    head: text.nullable(),
    target: text,
    draft: z.boolean()
  })
  const log = z.object({
    id: text,
    kind,
    iid: id,
    at: timestamp,
    version: text.optional(),
    state: z
      .enum([
        'delivered',
        'deliveryFailed',
        'legacy',
        'preview',
        'published',
        'skipped',
        'failed',
        'uncertain'
      ])
      .transform((state) =>
        state === 'delivered' || state === 'deliveryFailed' ? state : ('legacy' as const)
      ),
    detail: text
  })
  return z
    .object({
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
      observedMRs: z.record(key, review).optional(),
      deliveredIssues: z.record(key, z.literal(true)).optional(),
      reviews: z.record(key, review).optional(),
      triaged: z.record(key, z.literal(true)).optional(),
      issues: z.record(key, z.object({ done: text.optional() })).optional()
    })
    .transform(({ issues, reviews, triaged, queue, ...binding }) => {
      const deliveredIssues = binding.deliveredIssues ?? triaged ?? {}
      const observedMRs = binding.observedMRs ?? reviews ?? {}
      // Old observations already handed to a Bot must not be replayed as new events.
      for (const [iid, issue] of Object.entries(issues ?? {})) {
        if (issue.done) {
          deliveredIssues[iid] = true
        }
      }
      const pending: GitLabDelivery[] = []
      for (const { direct, prepared, ...job } of queue) {
        if (direct || prepared) {
          if (job.kind === 'issue') {
            deliveredIssues[job.iid] = true
          }
          continue
        }
        const prior = observedMRs[job.iid]
        const head = job.head ?? prior?.head
        const target = job.target ?? prior?.target
        const delivery = job.id
          ? {
              id: job.id,
              iid: job.iid,
              attempts: job.attempts,
              retryAt: job.retryAt,
              failure: job.failure
            }
          : { id: randomUUID(), iid: job.iid, attempts: 0, retryAt: 0 }
        if (job.kind === 'issue' && !deliveredIssues[job.iid]) {
          pending.push({ ...delivery, kind: 'issue' })
        } else if (job.kind === 'mr' && head && target) {
          pending.push({ ...delivery, kind: 'mr', head, target })
        }
      }
      return { ...binding, deliveredIssues, observedMRs, queue: pending }
    })
})

type Delivery = {
  id: string
  iid: number
  attempts: number
  retryAt: number
  failure?: string
}

export type GitLabDelivery = Delivery &
  ({ kind: 'issue' } | { kind: 'mr'; head: string; target: string })
export type Binding = z.infer<typeof bindingSchema>
export type GitLabTask = Omit<Binding, 'token'>
