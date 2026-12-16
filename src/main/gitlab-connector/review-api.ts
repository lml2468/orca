import { z } from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'

export const reviewOutcome = lazyZodSchema(() => z.enum(['comment', 'approve', 'request_changes']))
export type GitLabReviewOutcome = z.infer<typeof reviewOutcome>

export const reviewPosition = lazyZodSchema(() =>
  z.object({
    position_type: z.literal('text'),
    base_sha: z.string(),
    start_sha: z.string(),
    head_sha: z.string(),
    old_path: z.string(),
    new_path: z.string(),
    old_line: z.number().int().positive().nullish(),
    new_line: z.number().int().positive()
  })
)
export type ReviewPosition = z.infer<typeof reviewPosition>

export const inlineReviewNote = lazyZodSchema(() =>
  z.object({ id: z.string(), body: z.string(), position: reviewPosition })
)
export type InlineReviewNote = z.infer<typeof inlineReviewNote>

const storedPosition = lazyZodSchema(() => z.record(z.string(), z.unknown()).nullish())

const draft = lazyZodSchema(() =>
  z.object({
    id: z.number().int().positive(),
    author_id: z.number().int().positive(),
    note: z.string(),
    position: storedPosition
  })
)
const discussion = lazyZodSchema(() =>
  z.object({
    notes: z.array(
      z.object({
        author: z.object({ id: z.number() }),
        body: z.string(),
        position: storedPosition
      })
    )
  })
)
const reviewer = lazyZodSchema(() =>
  z.object({
    user: z.object({ id: z.number() }),
    state: z.string()
  })
)

const approval = lazyZodSchema(() =>
  z.object({ approved_by: z.array(z.object({ user: z.object({ id: z.number() }) })) })
)

type Call = <T>(
  schema: z.ZodType<T>,
  path: string,
  method?: string,
  body?: object
) => Promise<{ data: T }>
type List = <T>(schema: z.ZodType<T>, path: string) => Promise<T[]>

export function gitLabReviewApi(path: string, call: Call, list: List) {
  const pending = `${path}/draft_notes`
  return {
    drafts: () => list(draft, pending),
    discussions: async () =>
      (await list(discussion, `${path}/discussions`)).flatMap((row) => row.notes),
    reviewers: () => list(reviewer, `${path}/reviewers`),
    approvals: async () => (await call(approval, `${path}/approvals`)).data.approved_by,
    create: async (note: string, position?: ReviewPosition) =>
      (await call(draft, pending, 'POST', { note, position })).data,
    delete: async (id: number) => {
      await call(z.unknown(), `${pending}/${id}`, 'DELETE')
    },
    submit: async (outcome: GitLabReviewOutcome, head?: string) => {
      if (outcome === 'approve') {
        await call(approval, `${path}/approve`, 'POST', {
          sha: z
            .string()
            .regex(/^[0-9a-f]{40,64}$/)
            .parse(head),
          publish_review: true
        })
        return
      }
      const mode = outcome === 'request_changes' ? 'requested_changes' : 'reviewed'
      await call(z.unknown(), `${path}/notes`, 'POST', { body: `/submit_review ${mode}` })
    }
  }
}

export function reviewLine(patch: string, line: number) {
  let oldLine = 0
  let newLine = 0
  for (const row of patch.split('\n')) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row)
    if (hunk) {
      oldLine = Number(hunk[1])
      newLine = Number(hunk[2])
      continue
    }
    if (newLine === 0) {
      continue
    }
    if (row.startsWith('+') || row.startsWith(' ')) {
      if (newLine === line) {
        return { new_line: newLine, old_line: row.startsWith(' ') ? oldLine : undefined }
      }
      newLine++
    }
    if (row.startsWith('-') || row.startsWith(' ')) {
      oldLine++
    }
  }
  return undefined
}
