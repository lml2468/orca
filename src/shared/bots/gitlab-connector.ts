import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'

const text = () => z.string().trim().min(1).max(512)
export const GitLabBotSettings = lazyZodSchema(() =>
  z
    .object({
      issues: z.boolean(),
      reviews: z.boolean(),
      publish: z.boolean().default(false),
      labels: z
        .array(text().regex(/^[^,\r\n]+$/))
        .max(40)
        .default([]),
      targets: z.array(text()).max(32).default([])
    })
    .refine((v) => v.issues || v.reviews)
)
export const GitLabBotRequest = lazyZodSchema(() =>
  z.discriminatedUnion('action', [
    z.object({ action: z.literal('state'), botId: text() }),
    z.object({
      action: z.literal('save'),
      botId: text(),
      baseUrl: text(),
      project: text(),
      token: z.string().trim().max(512),
      settings: GitLabBotSettings,
      expectedId: z.string().nullable()
    }),
    z.object({
      action: z.enum(['pause', 'resume', 'sync', 'disconnect']),
      botId: text(),
      expectedId: text()
    })
  ])
)
export type GitLabBotSettings = z.infer<typeof GitLabBotSettings>
export type GitLabBotRequest = z.infer<typeof GitLabBotRequest>
export type GitLabJobKind = 'issue' | 'mr'
export type GitLabJobLog = {
  id: string
  kind: GitLabJobKind
  iid: number
  at: number
  version?: string
  state: 'preview' | 'published' | 'skipped' | 'failed' | 'uncertain'
  detail: string
}
export type GitLabBotView = {
  id: string
  baseUrl: string
  project: string
  username: string
  settings: GitLabBotSettings
  paused: boolean
  lastSync: number | null
  running: boolean
  error: string | null
  queued: number
  history: GitLabJobLog[]
}
export type GitLabBotResult =
  | { ok: true; value: GitLabBotView | null }
  | { ok: false; error: string }
