import { createHash } from 'node:crypto'
import type { z } from 'zod'
import { getSecretStore } from '../../../shared/secure-storage/secret-store'
import {
  GitLabTriageReadError,
  gitLabTriageNote,
  gitLabTriageNotes,
  gitLabTriageProjectReader,
  readGitLabTriageEvidence
} from './gitlab-project-reads'
import { gitLabTriageRequest } from './gitlab-project-write-request'
import type { GitLabTriageInbox } from './gitlab-triage-inbox'
import { confirmGitLabTriageLabel, planGitLabTriageLabel } from './gitlab-triage-label-writeback'
import type { GitLabTriageAction, GitLabTriageActionOutcome } from './gitlab-triage-writeback-store'

type Project = GitLabTriageAction & { token: string }
type Outcome = GitLabTriageActionOutcome
type Note = z.infer<typeof gitLabTriageNote>

function digest(body: string): string {
  return createHash('sha256').update(body).digest('hex')
}

function noteMarker(action: GitLabTriageAction): string {
  const key = JSON.stringify([action.instanceUrl, action.projectId, action.issueIid])
  return `<!-- orca-gitlab-triage:${digest(key)} -->`
}

function managed(note: Note, action: GitLabTriageAction): boolean {
  return (
    !note.system &&
    !note.internal &&
    !note.confidential &&
    (note.project_id === undefined || note.project_id === action.projectId) &&
    note.author.id === action.botUserId &&
    note.body.endsWith(noteMarker(action))
  )
}

async function findManagedNote(project: Project, signal: AbortSignal): Promise<Note | undefined> {
  const read = gitLabTriageProjectReader(project, signal)
  const notesPath = `issues/${project.issueIid}/notes`
  let matching: Note | undefined
  for (let page = 1; page <= 3; page++) {
    const response = await read(`${notesPath}?per_page=100&page=${page}`)
    const notes = gitLabTriageNotes.parse(response.value)
    for (const note of notes) {
      if (managed(note, project)) {
        if (matching) {
          throw new Error('Multiple Orca triage comments')
        }
        matching = note
      }
    }
    if (response.nextPage === '' || (response.nextPage === null && notes.length < 100)) {
      return matching
    }
  }
  throw new Error('Incomplete GitLab note inventory')
}

async function readManagedNote(project: Project, noteId: number, signal: AbortSignal) {
  const read = gitLabTriageProjectReader(project, signal)
  const readNote = await read(`issues/${project.issueIid}/notes/${noteId}`)
  const note = gitLabTriageNote.parse(readNote.value)
  return note.id === noteId && managed(note, project) ? note : undefined
}

async function reconcile(project: Project, signal: AbortSignal): Promise<Outcome> {
  if (project.effect === 'add_label' && project.target) {
    if (await confirmGitLabTriageLabel(project, project.target, signal)) {
      return { state: 'applied', reason: 'label_id_confirmed' }
    }
  } else if (project.effect === 'create_note' || project.effect === 'update_note') {
    const note = project.noteId
      ? await readManagedNote(project, project.noteId, signal)
      : await findManagedNote(project, signal)
    if (note && digest(note.body) === project.target) {
      return {
        state: 'applied',
        reason: 'managed_note_confirmed',
        note: { id: note.id, digest: project.target }
      }
    }
  }
  if (project.attempts < 2) {
    return { retryAt: Date.now() + 1_000 * 3 ** project.attempts }
  }
  return { state: 'review', reason: 'write_unconfirmed' }
}

async function planComment(project: Project, signal: AbortSignal) {
  const notesPath = `v4/projects/${project.projectId}/issues/${project.issueIid}/notes`
  const body = `${project.commentBody ?? 'Thanks for adding the requested details.'}\n\n${noteMarker(project)}`
  const target = digest(body)
  if (project.noteId) {
    const note = await readManagedNote(project, project.noteId, signal)
    if (
      !note ||
      project.noteBotUserId !== project.botUserId ||
      digest(note.body) !== project.noteDigest
    ) {
      return { state: 'review', reason: 'managed_note_changed' } as const
    }
    if (project.noteDigest === target) {
      return { state: 'skipped', reason: 'managed_note_unchanged' } as const
    }
    return {
      effect: 'update_note',
      target,
      request: () =>
        gitLabTriageRequest(project, `${notesPath}/${note.id}`, signal, {
          method: 'PUT',
          body: { body }
        })
    } as const
  }
  if (!project.commentBody) {
    return { state: 'skipped', reason: 'no_follow_up_needed' } as const
  }
  if (project.noteBotUserId || (await findManagedNote(project, signal))) {
    return { state: 'review', reason: 'managed_note_creation_already_reserved' } as const
  }
  return {
    effect: 'create_note',
    target,
    request: () =>
      gitLabTriageRequest(project, notesPath, signal, { method: 'POST', body: { body } })
  } as const
}

async function execute(
  store: GitLabTriageInbox,
  action: GitLabTriageAction,
  signal: AbortSignal
): Promise<Outcome | undefined> {
  if (action.state === 'queued' && !action.authorized) {
    return { state: 'skipped', reason: 'authorization_or_decision_changed' }
  }
  if (action.botUserId !== action.currentBotUserId) {
    return { state: 'review', reason: 'bot_identity_changed' }
  }
  let token: string
  try {
    token = getSecretStore().decryptString(Buffer.from(action.sealedProjectToken, 'base64'))
  } catch {
    return { state: 'review', reason: 'credential_unavailable' }
  }
  const project = { ...action, token }
  if (project.state === 'sent') {
    return reconcile(project, signal)
  }
  const current = await readGitLabTriageEvidence(
    project,
    project.triggeringNoteId
      ? { kind: 'note', issueIid: project.issueIid, noteId: project.triggeringNoteId }
      : { kind: 'issue', issueIid: project.issueIid, action: 'update' },
    signal
  )
  if (current.skipped || current.witness !== project.witness || !current.current.id) {
    return { state: 'skipped', reason: 'issue_evidence_changed' }
  }
  const plan =
    project.kind === 'label'
      ? await planGitLabTriageLabel(project, current.current.id, signal)
      : await planComment(project, signal)
  if (plan.state) {
    return plan
  }
  signal.throwIfAborted()
  if (!(await store.beginAction(action, plan.effect, plan.target))) {
    return { state: 'skipped', reason: 'authorization_or_decision_changed' }
  }
  // The durable 'sent' record precedes the request. Every outcome is resolved by a separate read.
  await plan
    .request()
    .then((response) => response.body?.cancel())
    .catch(() => undefined)
  return undefined
}

export async function processGitLabTriageAction(
  store: GitLabTriageInbox,
  action: GitLabTriageAction,
  signal: AbortSignal
): Promise<void> {
  const outcome = await execute(store, action, signal).catch((error: unknown): Outcome => {
    signal.throwIfAborted()
    if (
      action.attempts < 2 &&
      (action.state === 'sent' ||
        !(error instanceof GitLabTriageReadError) ||
        error.status === null ||
        error.status === 429 ||
        error.status >= 500)
    ) {
      return { retryAt: Date.now() + 1_000 * 3 ** action.attempts }
    }
    return {
      state: 'review',
      reason: action.state === 'sent' ? 'write_unconfirmed' : 'preflight_unavailable'
    }
  })
  if (outcome && !signal.aborted) {
    await store.settleAction(action, outcome)
  }
}
