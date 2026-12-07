import { chmodSync } from 'node:fs'
import { join } from 'node:path'
import SyncDatabase from '../../sqlite/sync-database'
import { migrateSqliteSchema } from '../../sqlite/sqlite-schema-write-floor'
import type { GitLabFeedDelivery } from '../../gitlab/triage/gitlab-project-contract'
import type { GitLabIssueStageDecision } from './gitlab-issue-stages'
import type { GitLabTriageBotConfig } from './gitlab-triage-bot-config'

type Assignment = Pick<GitLabTriageBotConfig, 'botId' | 'hookId'>

export type GitLabBotDecision = {
  decision: GitLabIssueStageDecision | { status: 'skipped'; reason: string }
  snapshot: string | null
}

const SCHEMA = [
  {
    raisesWriteFloor: true,
    sql: `
    CREATE TABLE gitlab_bot_cursors (
      bot_id TEXT NOT NULL,
      hook_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      PRIMARY KEY (bot_id, hook_id)
    );
    CREATE TABLE gitlab_bot_results (
      bot_id TEXT NOT NULL,
      hook_id TEXT NOT NULL,
      issue_iid INTEGER NOT NULL,
      delivery_id TEXT NOT NULL,
      evaluated_at INTEGER NOT NULL,
      snapshot TEXT,
      decision TEXT NOT NULL,
      PRIMARY KEY (bot_id, hook_id, issue_iid)
    );
  `
  }
]

export class GitLabTriageBotStore {
  private readonly db: SyncDatabase

  constructor(userDataPath: string) {
    const filename = join(userDataPath, 'gitlab-triage-bot.sqlite')
    this.db = new SyncDatabase(filename, { timeout: 1_000 })
    try {
      chmodSync(filename, 0o600)
      if (migrateSqliteSchema(this.db, SCHEMA) === 'read-only') {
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

  complete(
    assignment: Assignment,
    expected: number,
    delivery: GitLabFeedDelivery,
    result: GitLabBotDecision | null
  ): boolean {
    const { botId, hookId } = assignment
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (this.cursor(assignment) !== expected || delivery.sequence <= expected) {
        this.db.exec('ROLLBACK')
        return false
      }
      if (result) {
        this.db
          .prepare(`
          INSERT INTO gitlab_bot_results VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(bot_id, hook_id, issue_iid) DO UPDATE SET delivery_id=excluded.delivery_id,
            evaluated_at=excluded.evaluated_at, snapshot=excluded.snapshot, decision=excluded.decision
        `)
          .run(
            botId,
            hookId,
            delivery.event.issueIid,
            delivery.deliveryId,
            Date.now(),
            result.snapshot,
            JSON.stringify(result.decision)
          )
      }
      this.db
        .prepare(`
        INSERT INTO gitlab_bot_cursors VALUES (?, ?, ?)
        ON CONFLICT(bot_id, hook_id) DO UPDATE SET sequence=excluded.sequence
      `)
        .run(botId, hookId, delivery.sequence)
      this.db.exec('COMMIT')
      return true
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
