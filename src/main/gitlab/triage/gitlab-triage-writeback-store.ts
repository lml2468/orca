import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import type SyncDatabase from '../../sqlite/sync-database'
import type { GitLabTriageCompletion, GitLabTriageWork } from './gitlab-triage-work'

export const GITLAB_TRIAGE_WRITEBACK_MIGRATION = {
  raisesWriteFloor: true,
  sql: `
    CREATE TABLE gitlab_triage_write_authorizations (
      hook_id TEXT PRIMARY KEY REFERENCES gitlab_bindings(hook_id),
      after_sequence INTEGER NOT NULL
    );
    ALTER TABLE gitlab_triage_results ADD COLUMN mode TEXT NOT NULL DEFAULT 'dry_run';
    CREATE TABLE gitlab_triage_actions (
      id INTEGER PRIMARY KEY,
      hook_id TEXT NOT NULL REFERENCES gitlab_bindings(hook_id),
      issue_iid INTEGER NOT NULL,
      sequence INTEGER NOT NULL REFERENCES gitlab_inbox(sequence),
      kind TEXT NOT NULL,
      label_id INTEGER,
      label_name TEXT,
      label_conflicts TEXT,
      comment_body TEXT,
      witness TEXT NOT NULL,
      bot_user_id INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued',
      effect TEXT,
      target TEXT,
      reason TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      retry_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX gitlab_triage_actions_pending ON gitlab_triage_actions(state, retry_at, id);
    CREATE INDEX gitlab_triage_actions_issue ON gitlab_triage_actions(hook_id, issue_iid, id);
    CREATE TABLE gitlab_triage_managed_notes (
      hook_id TEXT NOT NULL REFERENCES gitlab_bindings(hook_id),
      issue_iid INTEGER NOT NULL,
      note_id INTEGER,
      body_digest TEXT,
      bot_user_id INTEGER NOT NULL,
      PRIMARY KEY (hook_id, issue_iid)
    );
  `
}

export function resetGitLabWriteAuthorization(db: SyncDatabase, hookId: string): void {
  db.prepare(`
    INSERT INTO gitlab_triage_write_authorizations (hook_id, after_sequence)
    SELECT ?, COALESCE(MAX(sequence), 0) FROM gitlab_inbox WHERE hook_id=?
    ON CONFLICT(hook_id) DO UPDATE SET after_sequence=excluded.after_sequence
  `).run(hookId, hookId)
}

type Result = NonNullable<Extract<GitLabTriageCompletion, { state: 'settled' }>['result']>

export function queueGitLabTriageActions(
  db: SyncDatabase,
  work: NonNullable<GitLabTriageWork>,
  { decision, witness }: Result
): void {
  if (!witness || work.policy.mode !== 'auto') {
    return
  }
  if (decision.status !== 'ready' && decision.status !== 'needs_details') {
    return
  }
  const insert = db.prepare(`
    INSERT INTO gitlab_triage_actions
      (hook_id, issue_iid, sequence, kind, label_id, label_name, label_conflicts, comment_body, witness, bot_user_id)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM gitlab_triage_write_authorizations
    WHERE hook_id=? AND after_sequence < ?
  `)
  const add = (
    kind: 'label' | 'comment',
    labelId: number | null,
    labelName: string | null,
    conflicts: string | null,
    body: string | null
  ) =>
    insert.run(
      work.hookId,
      work.event.issueIid,
      work.sequence,
      kind,
      labelId,
      labelName,
      conflicts,
      body,
      witness,
      work.botUserId,
      work.hookId,
      work.sequence
    )
  if (work.policy.autoLabels) {
    for (const label of decision.suggestedLabels) {
      const conflicts = [
        Object.values(work.policy.typeLabels),
        work.policy.areaLabels.map(({ labelId }) => labelId)
      ]
        .filter((ids) => ids.includes(label.id))
        .flat()
        .filter((id) => id !== label.id)
      add('label', label.id, label.name, JSON.stringify(conflicts), null)
    }
  }
  if (work.policy.autoComments) {
    add('comment', null, null, null, decision.commentDraft)
  }
}

const actionRow = lazyZodSchema(() =>
  z.object({
    id: z.number(),
    hookId: z.string(),
    issueIid: z.number(),
    sequence: z.number(),
    kind: z.enum(['label', 'comment']),
    botUserId: z.number(),
    currentBotUserId: z.number(),
    instanceUrl: z.string(),
    projectId: z.number(),
    sealedProjectToken: z.string(),
    labelId: z.number().nullable(),
    labelName: z.string().nullable(),
    labelConflicts: z.string().nullable(),
    commentBody: z.string().nullable(),
    witness: z.string(),
    state: z.enum(['queued', 'sent']),
    effect: z.enum(['add_label', 'create_note', 'update_note']).nullable(),
    target: z.string().nullable(),
    attempts: z.number(),
    retryAt: z.number(),
    authorized: z.number(),
    noteId: z.number().nullable(),
    noteDigest: z.string().nullable(),
    noteBotUserId: z.number().nullable(),
    previouslyAdded: z.number(),
    triggeringNoteId: z.number().nullable()
  })
)
export type GitLabTriageAction = z.infer<typeof actionRow>
type Effect = NonNullable<GitLabTriageAction['effect']>
export type GitLabTriageActionOutcome =
  | { retryAt: number }
  | {
      state: 'applied' | 'skipped' | 'review'
      reason: string
      note?: { id: number; digest: string }
    }

// This predicate is shared between selection and the transaction just before dispatch.
const AUTHORIZED = `
  EXISTS (SELECT 1 FROM gitlab_triage_write_authorizations a
    JOIN gitlab_triage_policies p ON p.hook_id=a.hook_id
    JOIN gitlab_triage_results r ON r.hook_id=a.hook_id AND r.issue_iid=t.issue_iid
    WHERE a.hook_id=t.hook_id AND a.after_sequence < t.sequence AND r.sequence=t.sequence
      AND json_extract(p.policy, '$.mode')='auto'
      AND json_extract(p.policy, CASE t.kind
        WHEN 'label' THEN '$.autoLabels' ELSE '$.autoComments' END)=1)
`

export function readNextGitLabTriageAction(db: SyncDatabase): GitLabTriageAction | null {
  const row = db
    .prepare(`
    SELECT t.id, t.hook_id AS hookId, t.issue_iid AS issueIid, t.sequence, t.kind,
      t.label_id AS labelId, t.label_name AS labelName, t.label_conflicts AS labelConflicts, t.comment_body AS commentBody,
      t.bot_user_id AS botUserId, b.bot_user_id AS currentBotUserId, b.instance_url AS instanceUrl,
      b.project_id AS projectId, b.sealed_project_token AS sealedProjectToken, t.witness,
      t.state, t.effect, t.target, t.attempts, t.retry_at AS retryAt, ${AUTHORIZED} AS authorized,
      n.note_id AS noteId, n.body_digest AS noteDigest, n.bot_user_id AS noteBotUserId,
      json_extract(i.event, '$.noteId') AS triggeringNoteId,
      EXISTS (SELECT 1 FROM gitlab_triage_actions previous
        WHERE previous.hook_id=t.hook_id AND previous.issue_iid=t.issue_iid
          AND previous.id < t.id AND previous.label_id=t.label_id
          AND previous.effect='add_label') AS previouslyAdded
    FROM gitlab_triage_actions t
    JOIN gitlab_bindings b ON b.hook_id=t.hook_id
    JOIN gitlab_inbox i ON i.sequence=t.sequence
    LEFT JOIN gitlab_triage_managed_notes n ON n.hook_id=t.hook_id AND n.issue_iid=t.issue_iid
    WHERE t.state='sent' OR (t.state='queued' AND NOT EXISTS (
      SELECT 1 FROM gitlab_triage_actions pending WHERE pending.hook_id=t.hook_id
        AND pending.issue_iid=t.issue_iid AND pending.state='sent' AND t.kind='comment'
        AND pending.kind='comment'))
    ORDER BY t.retry_at, t.id LIMIT 1
  `)
    .get()
  return row ? actionRow.parse(row) : null
}

export function beginGitLabTriageAction(
  db: SyncDatabase,
  action: GitLabTriageAction,
  effect: Effect,
  target: string
): boolean {
  db.exec('BEGIN IMMEDIATE')
  try {
    const changed = db
      .prepare(`
      UPDATE gitlab_triage_actions AS t SET state='sent', effect=?, target=?, retry_at=0, attempts=0
      WHERE t.id=? AND state='queued' AND ${AUTHORIZED}
        AND EXISTS (SELECT 1 FROM gitlab_bindings b WHERE b.hook_id=t.hook_id
          AND b.bot_user_id=t.bot_user_id AND b.sealed_project_token=?)
    `)
      .run(effect, target, action.id, action.sealedProjectToken).changes
    let reserved = true
    if (changed && effect === 'create_note') {
      reserved =
        db
          .prepare(`
        INSERT INTO gitlab_triage_managed_notes (hook_id, issue_iid, bot_user_id) VALUES (?, ?, ?)
        ON CONFLICT(hook_id, issue_iid) DO NOTHING
      `)
          .run(action.hookId, action.issueIid, action.botUserId).changes !== 0
    }
    db.exec(changed && reserved ? 'COMMIT' : 'ROLLBACK')
    return changed !== 0 && reserved
  } catch (error) {
    if (db.isTransaction) {
      db.exec('ROLLBACK')
    }
    throw error
  }
}

export function settleGitLabTriageAction(
  db: SyncDatabase,
  action: GitLabTriageAction,
  outcome: GitLabTriageActionOutcome
): void {
  if ('retryAt' in outcome) {
    db.prepare(`
      UPDATE gitlab_triage_actions SET retry_at=?, attempts=attempts+1
      WHERE id=? AND state=?
    `).run(outcome.retryAt, action.id, action.state)
    return
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    const settled = db
      .prepare(`
      UPDATE gitlab_triage_actions SET state=?, reason=?, retry_at=0 WHERE id=? AND state=?
    `)
      .run(outcome.state, outcome.reason, action.id, action.state)
    if (settled.changes && outcome.note) {
      db.prepare(`
        UPDATE gitlab_triage_managed_notes SET note_id=?, body_digest=?
        WHERE hook_id=? AND issue_iid=? AND bot_user_id=?
      `).run(outcome.note.id, outcome.note.digest, action.hookId, action.issueIid, action.botUserId)
    }
    db.exec('COMMIT')
  } catch (error) {
    if (db.isTransaction) {
      db.exec('ROLLBACK')
    }
    throw error
  }
}

export function listGitLabTriageActions(db: SyncDatabase, hookId: string): unknown[] {
  return db
    .prepare(`
    SELECT t.id, t.issue_iid AS issueIid, i.delivery_id AS deliveryId, t.kind, t.label_id AS labelId,
      t.effect, t.state, t.reason, n.note_id AS managedNoteId
    FROM gitlab_triage_actions t JOIN gitlab_inbox i ON i.sequence=t.sequence
    LEFT JOIN gitlab_triage_managed_notes n ON n.hook_id=t.hook_id AND n.issue_iid=t.issue_iid
      AND t.kind='comment'
    WHERE t.hook_id=? ORDER BY t.id DESC LIMIT 100
  `)
    .all(hookId)
}
