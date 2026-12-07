import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'

const positiveId = lazyZodSchema(() => z.number().int().positive())
const projectEnvelope = lazyZodSchema(() =>
  z.object({
    project: z.object({ id: positiveId }),
    project_id: positiveId.optional(),
    object_attributes: z.object({ project_id: positiveId.optional() }),
    issue: z.object({ project_id: positiveId.optional() }).optional()
  })
)

const issueEvent = lazyZodSchema(() =>
  z.object({
    object_kind: z.literal('issue'),
    object_attributes: z.object({
      iid: positiveId,
      action: z.string(),
      confidential: z.boolean().optional()
    }),
    changes: z
      .object({
        title: z.unknown().optional(),
        description: z.unknown().optional(),
        labels: z.unknown().optional(),
        issue_type: z.unknown().optional(),
        confidential: z.object({ previous: z.boolean(), current: z.boolean() }).optional()
      })
      .optional()
  })
)

const noteEvent = lazyZodSchema(() =>
  z.object({
    object_kind: z.literal('note'),
    object_attributes: z.object({
      action: z.string().optional(),
      id: positiveId,
      noteable_type: z.string(),
      author_id: positiveId,
      internal: z.boolean().optional(),
      confidential: z.boolean().optional(),
      system: z.boolean().optional()
    }),
    issue: z.object({ iid: positiveId, confidential: z.boolean().optional() }).optional()
  })
)

export type GitLabTriageEvent =
  | { kind: 'issue'; issueIid: number; action: 'open' | 'reopen' | 'close' | 'update' }
  | { kind: 'note'; issueIid: number; noteId: number }

export function parseGitLabTriageEvent(
  kind: string,
  payload: unknown,
  projectId: number,
  botUserId: number
): GitLabTriageEvent | 'ignore' | 'invalid' | 'wrong-project' {
  if (kind !== 'Issue Hook' && kind !== 'Confidential Issue Hook' && kind !== 'Note Hook') {
    return 'ignore'
  }
  const routing = projectEnvelope.safeParse(payload)
  if (!routing.success) {
    return 'invalid'
  }
  const { project, project_id, object_attributes, issue } = routing.data
  if (
    [project.id, project_id, object_attributes.project_id, issue?.project_id].some(
      (id) => id !== undefined && id !== projectId
    )
  ) {
    return 'wrong-project'
  }
  if (kind === 'Issue Hook' || kind === 'Confidential Issue Hook') {
    const parsed = issueEvent.safeParse(payload)
    if (!parsed.success) {
      return 'invalid'
    }
    const { iid, action, confidential } = parsed.data.object_attributes
    const changes = parsed.data.changes
    if (
      action === 'update' &&
      changes?.confidential &&
      changes.confidential.previous !== changes.confidential.current
    ) {
      // The event only carries identity so a previously visible assessment can expire.
      return { kind: 'issue', issueIid: iid, action: 'update' }
    }
    if (
      confidential ||
      kind === 'Confidential Issue Hook' ||
      (action !== 'open' &&
        action !== 'reopen' &&
        action !== 'close' &&
        (action !== 'update' ||
          (changes?.title === undefined &&
            changes?.description === undefined &&
            changes?.labels === undefined &&
            changes?.issue_type === undefined)))
    ) {
      return 'ignore'
    }
    return { kind: 'issue', issueIid: iid, action }
  }
  const parsed = noteEvent.safeParse(payload)
  if (!parsed.success) {
    return 'invalid'
  }
  const note = parsed.data.object_attributes
  if (
    parsed.data.issue &&
    !parsed.data.issue.confidential &&
    note.noteable_type === 'Issue' &&
    !note.system &&
    note.author_id !== botUserId &&
    (note.action === 'delete' || (note.action === 'update' && (note.confidential || note.internal)))
  ) {
    return { kind: 'issue', issueIid: parsed.data.issue.iid, action: 'update' }
  }
  if (
    note.noteable_type !== 'Issue' ||
    (note.action !== undefined && note.action !== 'create' && note.action !== 'update') ||
    note.internal ||
    note.confidential ||
    note.system ||
    parsed.data.issue?.confidential ||
    note.author_id === botUserId
  ) {
    return 'ignore'
  }
  return parsed.data.issue
    ? { kind: 'note', issueIid: parsed.data.issue.iid, noteId: note.id }
    : 'invalid'
}

export const gitLabStoredEvent = lazyZodSchema(() =>
  z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('issue'),
      issueIid: z.number().int().positive(),
      action: z.enum(['open', 'reopen', 'close', 'update'])
    }),
    z.object({
      kind: z.literal('note'),
      issueIid: z.number().int().positive(),
      noteId: z.number().int().positive()
    })
  ])
)
