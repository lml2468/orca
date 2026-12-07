import { chmodSync } from 'node:fs'
import { join } from 'node:path'
import SyncDatabase from '../../sqlite/sync-database'
import { migrateSqliteSchema } from '../../sqlite/sqlite-schema-write-floor'
import type { GitLabFeedDelivery } from '../../gitlab/triage/gitlab-project-contract'
import { gitLabStoredEvent } from '../../gitlab/triage/gitlab-triage-event'
import { GITLAB_BOT_STORAGE_MIGRATIONS } from './gitlab-triage-bot-schema'
import type { GitLabIssueStageDecision } from './gitlab-issue-stages'
import type { GitLabTriageBotConfig } from './gitlab-triage-bot-config'

type Assignment = Pick<GitLabTriageBotConfig, 'botId' | 'hookId'>

export type GitLabBotDecision = {
  decision: GitLabIssueStageDecision | { status: 'skipped'; reason: string }
  snapshot: string | null
}
export type GitLabBotWork = GitLabFeedDelivery & { attempts: number }
type AssessmentFailure = { reason: string; retryAt: number | null }

const DELIVERY_COLUMNS = 'sequence, delivery_id AS deliveryId, event, attempts'

export class GitLabTriageBotStore {
  private readonly db: SyncDatabase

  constructor(userDataPath: string) {
    const filename = join(userDataPath, 'gitlab-triage-bot.sqlite')
    this.db = new SyncDatabase(filename, { timeout: 1_000 })
    try {
      chmodSync(filename, 0o600)
      if (migrateSqliteSchema(this.db, GITLAB_BOT_STORAGE_MIGRATIONS) === 'read-only') {
        throw new Error('GitLab Bot storage requires a newer Orca version')
      }
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  cursor({ botId, hookId }: Assignment): number {
    const row = this.db
      .prepare('SELECT sequence FROM gitlab_bot_cursors WHERE bot_id=? AND hook_id=?')
      .get(botId, hookId)
    return Number(row?.sequence ?? 0)
  }

  snapshot({ botId, hookId }: Assignment, iid: number) {
    const row = this.db
      .prepare(
        'SELECT snapshot FROM gitlab_bot_results WHERE bot_id=? AND hook_id=? AND issue_iid=?'
      )
      .get(botId, hookId, iid)
    return typeof row?.snapshot === 'string' ? row.snapshot : null
  }

  accept(assignment: Assignment, expected: number, deliveries: readonly GitLabFeedDelivery[]) {
    return this.transaction(() => {
      if (this.cursor(assignment) !== expected) {
        return false
      }
      let sequence = expected
      const insert = this.db.prepare(`
        INSERT INTO gitlab_bot_deliveries
          (bot_id, hook_id, sequence, delivery_id, issue_iid, event, accepted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      for (const delivery of deliveries) {
        if (delivery.sequence <= sequence) {
          throw new Error('GitLab Feed deliveries must advance in sequence order')
        }
        insert.run(
          assignment.botId,
          assignment.hookId,
          delivery.sequence,
          delivery.deliveryId,
          delivery.event.issueIid,
          JSON.stringify(delivery.event),
          Date.now()
        )
        sequence = delivery.sequence
      }
      if (sequence !== expected) {
        this.db
          .prepare(`
            INSERT INTO gitlab_bot_cursors VALUES (?, ?, ?)
            ON CONFLICT(bot_id, hook_id) DO UPDATE SET sequence=excluded.sequence
          `)
          .run(assignment.botId, assignment.hookId, sequence)
      }
      return true
    })
  }

  nextDelivery(
    { botId, hookId }: Assignment,
    now: number,
    activeIssueIids: readonly number[] = []
  ): GitLabBotWork | null {
    const row = this.db
      .prepare(`
        SELECT ${DELIVERY_COLUMNS} FROM gitlab_bot_deliveries AS queued
        WHERE bot_id = ? AND hook_id = ? AND state = 'pending' AND retry_at <= ?
          AND issue_iid NOT IN (SELECT value FROM json_each(?))
          AND NOT EXISTS (
            SELECT 1 FROM gitlab_bot_deliveries AS prior
            WHERE prior.bot_id = queued.bot_id AND prior.hook_id = queued.hook_id
              AND prior.issue_iid = queued.issue_iid AND prior.sequence < queued.sequence
              AND prior.state = 'pending'
          )
        ORDER BY sequence LIMIT 1
      `)
      .get(botId, hookId, now, JSON.stringify(activeIssueIids))
    return row
      ? {
          sequence: Number(row.sequence),
          deliveryId: String(row.deliveryId),
          event: gitLabStoredEvent.parse(JSON.parse(String(row.event))),
          attempts: Number(row.attempts)
        }
      : null
  }

  failDelivery({ botId, hookId }: Assignment, delivery: GitLabBotWork, failure: AssessmentFailure) {
    this.db
      .prepare(`
        UPDATE gitlab_bot_deliveries SET attempts = attempts + 1, state = ?, retry_at = ?, error = ?
        WHERE bot_id = ? AND hook_id = ? AND sequence = ? AND state = 'pending' AND attempts = ?
      `)
      .run(
        failure.retryAt === null ? 'failed' : 'pending',
        failure.retryAt ?? 0,
        failure.reason,
        botId,
        hookId,
        delivery.sequence,
        delivery.attempts
      )
  }

  complete(
    assignment: Assignment,
    delivery: GitLabBotWork,
    result: GitLabBotDecision | null,
    report: string | null
  ): boolean {
    const { botId, hookId } = assignment
    return this.transaction(() => {
      const settled = this.db
        .prepare(`
          UPDATE gitlab_bot_deliveries SET state = 'done', error = NULL
          WHERE bot_id = ? AND hook_id = ? AND sequence = ? AND delivery_id = ?
            AND state = 'pending' AND attempts = ?
        `)
        .run(botId, hookId, delivery.sequence, delivery.deliveryId, delivery.attempts)
      if (settled.changes === 0) {
        return false
      }
      if (result) {
        const written = this.db
          .prepare(`
          INSERT INTO gitlab_bot_results
            (bot_id, hook_id, issue_iid, delivery_id, evaluated_at, snapshot, decision, sequence)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(bot_id, hook_id, issue_iid) DO UPDATE SET delivery_id=excluded.delivery_id,
            evaluated_at=excluded.evaluated_at, snapshot=excluded.snapshot, decision=excluded.decision,
            sequence=excluded.sequence
          WHERE excluded.sequence > gitlab_bot_results.sequence
        `)
          .run(
            botId,
            hookId,
            delivery.event.issueIid,
            delivery.deliveryId,
            Date.now(),
            result.snapshot,
            JSON.stringify(result.decision),
            delivery.sequence
          )
        if (written.changes !== 0 && report !== null) {
          this.db
            .prepare(`
              INSERT INTO gitlab_bot_notifications (bot_id, hook_id, sequence, delivery_id, body)
              VALUES (?, ?, ?, ?, ?)
            `)
            .run(botId, hookId, delivery.sequence, delivery.deliveryId, report)
        }
      }
      return true
    })
  }

  nextNotification({ botId, hookId }: Assignment, now: number) {
    const row = this.db
      .prepare(`
        SELECT sequence, delivery_id AS deliveryId, body, attempts FROM gitlab_bot_notifications
        WHERE bot_id = ? AND hook_id = ? AND retry_at <= ? ORDER BY retry_at, sequence LIMIT 1
      `)
      .get(botId, hookId, now)
    return row
      ? {
          sequence: Number(row.sequence),
          deliveryId: String(row.deliveryId),
          body: String(row.body),
          attempts: Number(row.attempts)
        }
      : null
  }

  finishNotification(
    { botId, hookId }: Assignment,
    notification: { sequence: number; attempts: number },
    retryAt: number | null
  ): void {
    if (retryAt === null) {
      this.db
        .prepare(`
          DELETE FROM gitlab_bot_notifications
          WHERE bot_id = ? AND hook_id = ? AND sequence = ? AND attempts = ?
        `)
        .run(botId, hookId, notification.sequence, notification.attempts)
    } else {
      this.db
        .prepare(`
          UPDATE gitlab_bot_notifications SET retry_at = ?, attempts = attempts + 1
          WHERE bot_id = ? AND hook_id = ? AND sequence = ? AND attempts = ?
        `)
        .run(retryAt, botId, hookId, notification.sequence, notification.attempts)
    }
  }

  deliveryStatus({ botId, hookId }: Assignment) {
    const pending = this.db
      .prepare(`
        SELECT COUNT(*) AS count, MIN(accepted_at) AS oldestAt FROM gitlab_bot_deliveries
        WHERE bot_id = ? AND hook_id = ? AND state = 'pending'
      `)
      .get(botId, hookId)
    const failed = this.db
      .prepare(`
        SELECT sequence, delivery_id AS deliveryId, issue_iid AS issueIid, error, attempts
        FROM gitlab_bot_deliveries WHERE bot_id = ? AND hook_id = ? AND state = 'failed'
        ORDER BY sequence DESC LIMIT 100
      `)
      .all(botId, hookId)
    const notifications = this.db
      .prepare(`
        SELECT COUNT(*) AS count FROM gitlab_bot_notifications WHERE bot_id = ? AND hook_id = ?
      `)
      .get(botId, hookId)
    return {
      cursor: this.cursor({ botId, hookId }),
      pending: Number(pending?.count ?? 0),
      oldestPendingAt: pending?.oldestAt ?? null,
      notifications: Number(notifications?.count ?? 0),
      failed
    }
  }

  retryDelivery({ botId, hookId }: Assignment, sequence: number) {
    return (
      this.db
        .prepare(`
          UPDATE gitlab_bot_deliveries SET state = 'pending', attempts = 0, retry_at = 0, error = NULL
          WHERE bot_id = ? AND hook_id = ? AND sequence = ? AND state = 'failed'
        `)
        .run(botId, hookId, sequence).changes !== 0
    )
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = operation()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      if (this.db.isTransaction) {
        this.db.exec('ROLLBACK')
      }
      throw error
    }
  }

  results({ botId, hookId }: Assignment) {
    return this.db
      .prepare(`
      SELECT issue_iid AS issueIid, delivery_id AS deliveryId, evaluated_at AS evaluatedAt, decision
      FROM gitlab_bot_results WHERE bot_id=? AND hook_id=? ORDER BY evaluated_at DESC LIMIT 100
    `)
      .all(botId, hookId)
      .map(({ decision, ...row }) => {
        const parsed: unknown = JSON.parse(String(decision))
        return {
          ...row,
          botId,
          mode: 'dry_run',
          decision: parsed
        }
      })
  }

  shrinkMemory(): void {
    this.db.pragma('shrink_memory')
  }

  close(): void {
    this.db.close()
  }
}
