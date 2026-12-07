import { createHash } from 'node:crypto'
import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import type { GitLabTriageEvent } from './gitlab-triage-event'

const id = lazyZodSchema(() => z.number().int().positive())
const issueVisibility = lazyZodSchema(() =>
  z.object({
    iid: id,
    project_id: id,
    confidential: z.boolean(),
    issue_type: z.string().optional(),
    labels: z.array(z.string())
  })
)
const issue = lazyZodSchema(() =>
  issueVisibility.extend({
    id: id.optional(),
    title: z.string(),
    description: z.string().nullable(),
    state: z.string()
  })
)
const candidates = lazyZodSchema(() =>
  z.array(issueVisibility.extend({ title: z.string(), description: z.string().nullish() }))
)
export const gitLabTriageNote = lazyZodSchema(() =>
  z.object({
    id,
    body: z.string(),
    author: z.object({ id }),
    system: z.boolean(),
    internal: z.boolean().optional(),
    confidential: z.boolean().optional(),
    project_id: id.optional()
  })
)
export const gitLabTriageNotes = lazyZodSchema(() => z.array(gitLabTriageNote))
const labels = lazyZodSchema(() =>
  z.array(z.object({ id, name: z.string(), archived: z.boolean().optional() }))
)

export type GitLabTriageProject = {
  instanceUrl: string
  projectId: number
  botUserId: number
  token: string
}

export class GitLabTriageReadError extends Error {
  constructor(readonly status: number | null) {
    super('Could not read current GitLab triage inputs')
  }
}

export async function readGitLabTriageJson(
  instanceUrl: string,
  endpoint: string,
  token: string,
  signal: AbortSignal
): Promise<{ value: unknown; nextPage: string | null }> {
  const response = await fetch(`${instanceUrl}/api/v4/${endpoint}`, {
    headers: { 'PRIVATE-TOKEN': token },
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)])
  }).catch(() => {
    throw new GitLabTriageReadError(null)
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new GitLabTriageReadError(response.status)
  }
  return { value: await response.json(), nextPage: response.headers.get('x-next-page') }
}

function issueExclusion(
  row: z.infer<typeof issueVisibility>
): 'confidential' | 'manual_policy' | null {
  if (row.confidential) {
    return 'confidential'
  }
  if (
    (row.issue_type !== undefined && row.issue_type !== 'issue') ||
    row.labels.some((name) => /^(?:security|vulnerability|incident)(?:$|\s|[:/_-])/i.test(name))
  ) {
    return 'manual_policy'
  }
  return null
}

export function gitLabTriageProjectReader(project: GitLabTriageProject, signal: AbortSignal) {
  return (path: string) =>
    readGitLabTriageJson(
      project.instanceUrl,
      `projects/${project.projectId}/${path}`,
      project.token,
      signal
    )
}

export async function readGitLabTriageEvidence(
  project: GitLabTriageProject,
  event: GitLabTriageEvent,
  signal: AbortSignal
) {
  const read = gitLabTriageProjectReader(project, signal)
  const issuePath = `issues/${event.issueIid}`
  const found = await read(issuePath).catch((error: unknown) => {
    if (error instanceof GitLabTriageReadError && error.status === 404) {
      return null
    }
    throw error
  })
  if (!found) {
    return { skipped: 'not_found' } as const
  }
  const current = issue.parse(found.value)
  if (current.iid !== event.issueIid || current.project_id !== project.projectId) {
    throw new GitLabTriageReadError(null)
  }
  const exclusion = issueExclusion(current)
  if (exclusion) {
    return { skipped: exclusion } as const
  }
  if (current.state !== 'opened') {
    return { skipped: 'closed' } as const
  }
  const notesPage = await read(`${issuePath}/notes?sort=desc&order_by=created_at&per_page=25`)
  const currentNotes = gitLabTriageNotes.parse(notesPage.value).slice(0, 25)
  const notesMayBeOmitted =
    Boolean(notesPage.nextPage) || (notesPage.nextPage === null && currentNotes.length === 25)
  const visibleNote = (row: z.infer<typeof gitLabTriageNote>): boolean =>
    (row.project_id === undefined || row.project_id === project.projectId) &&
    !row.system &&
    !row.internal &&
    !row.confidential &&
    row.author.id !== project.botUserId
  const visible = currentNotes.filter(visibleNote)
  const visibleNotes = visible.slice(0, 15)
  let notesOmitted = notesMayBeOmitted || visible.length > 15
  if (event.kind === 'note' && !visibleNotes.some((row) => row.id === event.noteId)) {
    let target = currentNotes.find((row) => row.id === event.noteId)
    if (!target) {
      const foundNote = await read(`${issuePath}/notes/${event.noteId}`).catch((error: unknown) => {
        if (error instanceof GitLabTriageReadError && error.status === 404) {
          return null
        }
        throw error
      })
      if (!foundNote) {
        return { skipped: 'note_not_found' } as const
      }
      target = gitLabTriageNote.parse(foundNote.value)
      if (target.id !== event.noteId) {
        throw new GitLabTriageReadError(null)
      }
    }
    if (!visibleNote(target)) {
      return { skipped: 'note_not_visible' } as const
    }
    notesOmitted ||= visibleNotes.length === 15
    visibleNotes.splice(14, 1, target)
  }
  const evidence = {
    issue: {
      iid: current.iid,
      title: current.title.slice(0, 512),
      description: (current.description ?? '').slice(0, 16_000)
    },
    notes: visibleNotes.map((row) => ({ id: row.id, body: row.body.slice(0, 2_000) }))
  }
  const witness = createHash('sha256')
    .update(
      JSON.stringify({
        id: current.id,
        title: current.title,
        description: current.description,
        labels: current.labels.toSorted(),
        notes: visibleNotes.map(({ id, body }) => ({ id, body }))
      })
    )
    .digest('hex')
  const coverage = {
    titleTruncated: current.title.length > 512,
    descriptionTruncated: (current.description?.length ?? 0) > 16_000,
    notesOmitted,
    truncatedNoteIds: visibleNotes.filter(({ body }) => body.length > 2_000).map(({ id }) => id)
  }
  return { current, evidence, witness, coverage }
}

export async function readGitLabIssueSnapshot(
  project: GitLabTriageProject,
  event: GitLabTriageEvent,
  signal: AbortSignal,
  includeCandidateSummaries = true,
  requestedLabels?: ReadonlySet<number>
) {
  const evidence = await readGitLabTriageEvidence(project, event, signal)
  if (evidence.skipped) {
    return { skipped: evidence.skipped } as const
  }
  const { current, witness } = evidence
  const read = gitLabTriageProjectReader(project, signal)
  const query = new URLSearchParams({
    scope: 'all',
    state: 'all',
    issue_type: 'issue',
    confidential: 'false',
    search: current.title.trim().slice(0, 120),
    per_page: '20'
  })
  const approvedIds = requestedLabels ? new Set(requestedLabels) : null
  const availableLabels = async (): Promise<{ id: number; name: string }[]> => {
    const approved: { id: number; name: string }[] = []
    for (let page = 1; (approvedIds === null || approvedIds.size > 0) && page <= 3; page++) {
      const response = await read(`labels?per_page=100&page=${page}`)
      const rows = labels.parse(response.value)
      for (const row of rows) {
        if (!row.archived && (approvedIds === null || approvedIds.delete(row.id))) {
          approved.push({ id: row.id, name: row.name })
        }
      }
      if (response.nextPage === '' || rows.length < 100) {
        break
      }
    }
    return approved.sort((first, second) => first.id - second.id)
  }
  const [candidateResponse, approved] = await Promise.all([
    read(`issues?${query}`),
    availableLabels()
  ])
  const context = {
    ...evidence.evidence,
    candidates: candidates
      .parse(candidateResponse.value)
      .filter(
        (row) =>
          row.project_id === project.projectId && row.iid !== current.iid && !issueExclusion(row)
      )
      .slice(0, 12)
      .map((row) => ({
        iid: row.iid,
        title: row.title.slice(0, 512),
        ...(includeCandidateSummaries && row.description
          ? { summary: row.description.slice(0, 500) }
          : {})
      }))
  }
  return {
    context,
    witness,
    coverage: evidence.coverage,
    assignedLabels: current.labels.toSorted(),
    availableLabels: approved
  }
}
