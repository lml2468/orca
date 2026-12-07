import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import type SyncDatabase from '../../sqlite/sync-database'
import type { GitLabIssueStageDecision } from '../../bots/gitlab-triage/gitlab-issue-stages'
import { gitLabTriagePolicy, type GitLabTriageDecision } from './gitlab-triage-decision'
import { gitLabStoredEvent, type GitLabTriageEvent } from './gitlab-triage-event'
import { queueGitLabTriageActions } from './gitlab-triage-writeback-store'

export const GITLAB_TRIAGE_WORK_MIGRATION = {
  raisesWriteFloor: false,
  sql: `
    CREATE TABLE IF NOT EXISTS gitlab_triage_policies (
      hook_id TEXT PRIMARY KEY NOT NULL REFERENCES gitlab_bindings(hook_id),
      policy TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS gitlab_triage_work (
      sequence INTEGER PRIMARY KEY REFERENCES gitlab_inbox(sequence),
      retry_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL,
      state TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS gitlab_triage_results (
      hook_id TEXT NOT NULL REFERENCES gitlab_bindings(hook_id),
      issue_iid INTEGER NOT NULL,
      sequence INTEGER NOT NULL REFERENCES gitlab_inbox(sequence),
      snapshot TEXT,
      evaluated_at INTEGER NOT NULL,
      decision TEXT NOT NULL,
      PRIMARY KEY (hook_id, issue_iid)
    );
  `
}

const workRow = lazyZodSchema(() =>
  z.object({
    sequence: z.number().int().positive(),
    hookId: z.string(),
    instanceUrl: z.string(),
    projectId: z.number().int().positive(),
    botUserId: z.number().int().positive(),
    sealedProjectToken: z.string(),
    deliveryId: z.string(),
    storedEvent: z.string(),
    storedPolicy: z.string().nullable(),
    snapshot: z.string().nullable(),
    retryAt: z.number().int().nonnegative(),
    attempts: z.number().int().nonnegative(),
    authorizationAfter: z.number().nullable()
  })
)
export type GitLabTriageWork = ReturnType<typeof readNextGitLabTriageWork>
type Work = NonNullable<GitLabTriageWork>

export type GitLabTriageCompletion =
  | { state: 'retry'; retryAt: number }
  | {
      state: 'settled'
      result?: {
        snapshot: string | null
        decision: GitLabTriageDecision | GitLabIssueStageDecision
        witness?: string
      }
    }

export function readNextGitLabTriageWork(db: SyncDatabase) {
  const row = db
    .prepare(`
    SELECT i.sequence, i.hook_id AS hookId, i.delivery_id AS deliveryId, i.event AS storedEvent,
      b.instance_url AS instanceUrl, b.project_id AS projectId, b.bot_user_id AS botUserId,
      b.sealed_project_token AS sealedProjectToken, p.policy AS storedPolicy, r.snapshot,
      COALESCE(w.retry_at, 0) AS retryAt, COALESCE(w.attempts, 0) AS attempts,
      a.after_sequence AS authorizationAfter
    FROM gitlab_inbox i
    JOIN gitlab_bindings b ON i.hook_id=b.hook_id
    JOIN gitlab_triage_policies p ON p.hook_id=b.hook_id
      AND (json_extract(p.policy, '$.mode') IN ('auto', 'dry_run')
        OR (json_extract(p.policy, '$.mode') IS NULL AND json_extract(p.policy, '$.dryRunEnabled')=1))
    LEFT JOIN gitlab_triage_write_authorizations a ON a.hook_id=b.hook_id
      AND a.after_sequence < i.sequence AND json_extract(p.policy, '$.mode')='auto'
    LEFT JOIN gitlab_triage_work w ON i.sequence=w.sequence
    LEFT JOIN gitlab_triage_results r ON r.hook_id=i.hook_id AND r.issue_iid=json_extract(i.event, '$.issueIid')
    WHERE w.state IS NULL OR w.state='retry'
    ORDER BY COALESCE(w.retry_at, 0), i.sequence LIMIT 1
  `)
    .get()
  if (!row) {
    return null
  }
  const parsed = workRow.parse(row)
  const event: GitLabTriageEvent = gitLabStoredEvent.parse(JSON.parse(parsed.storedEvent))
  return {
    ...parsed,
    event,
    policy: gitLabTriagePolicy.parse(parsed.storedPolicy ? JSON.parse(parsed.storedPolicy) : {})
  }
}

export function completeGitLabTriageWork(
  db: SyncDatabase,
  work: Work,
  completion: GitLabTriageCompletion,
  executionMode: 'configured' | 'dry_run' = 'configured'
): boolean {
  db.exec('BEGIN IMMEDIATE')
  try {
    const binding = db
      .prepare(`
      SELECT b.sealed_project_token, b.bot_user_id, p.policy
      FROM gitlab_bindings b LEFT JOIN gitlab_triage_policies p ON p.hook_id=b.hook_id
      WHERE b.hook_id=?
    `)
      .get(work.hookId)
    if (
      binding?.sealed_project_token !== work.sealedProjectToken ||
      binding.bot_user_id !== work.botUserId ||
      binding.policy !== work.storedPolicy
    ) {
      db.exec('ROLLBACK')
      return false
    }
    const updated = db
      .prepare(`
      INSERT INTO gitlab_triage_work (sequence, retry_at, attempts, state) VALUES (?, ?, ?, ?)
      ON CONFLICT(sequence) DO UPDATE SET retry_at=excluded.retry_at, attempts=excluded.attempts, state=excluded.state
      WHERE gitlab_triage_work.state='retry' AND gitlab_triage_work.attempts=?
    `)
      .run(
        work.sequence,
        completion.state === 'retry' ? completion.retryAt : 0,
        work.attempts + 1,
        completion.state,
        work.attempts
      )
    if (updated.changes && completion.state === 'settled' && completion.result) {
      const authorized = db
        .prepare(`
        SELECT 1 AS enabled FROM gitlab_triage_write_authorizations
        WHERE hook_id=? AND after_sequence < ?
      `)
        .get(work.hookId, work.sequence)
      const mode =
        executionMode === 'configured' && work.policy.mode === 'auto' && authorized
          ? 'auto'
          : 'dry_run'
      const result = db
        .prepare(`
        INSERT INTO gitlab_triage_results
          (hook_id, issue_iid, sequence, snapshot, evaluated_at, decision, mode)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(hook_id, issue_iid) DO UPDATE SET sequence=excluded.sequence,
          snapshot=excluded.snapshot, evaluated_at=excluded.evaluated_at, decision=excluded.decision, mode=excluded.mode
        WHERE gitlab_triage_results.sequence <= excluded.sequence
      `)
        .run(
          work.hookId,
          work.event.issueIid,
          work.sequence,
          completion.result.snapshot,
          Date.now(),
          JSON.stringify(completion.result.decision),
          mode
        )
      if (result.changes && mode === 'auto') {
        queueGitLabTriageActions(db, work, completion.result)
      }
    }
    db.exec('COMMIT')
    return updated.changes > 0
  } catch (error) {
    if (db.isTransaction) {
      db.exec('ROLLBACK')
    }
    throw error
  }
}

export function listGitLabTriageResults(db: SyncDatabase, hookId: string): unknown[] {
  return db
    .prepare(`
    SELECT r.issue_iid AS issueIid, r.evaluated_at AS evaluatedAt,
      i.delivery_id AS deliveryId, r.decision, r.mode
    FROM gitlab_triage_results r JOIN gitlab_inbox i ON i.sequence=r.sequence
    WHERE r.hook_id=? ORDER BY r.evaluated_at DESC, r.sequence DESC LIMIT 100
  `)
    .all(hookId)
    .map(({ decision, ...row }) => ({
      ...row,
      decision: JSON.parse(String(decision))
    }))
}
