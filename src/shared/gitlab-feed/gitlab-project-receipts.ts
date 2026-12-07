import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import {
  migrateSqliteSchema,
  type SqliteMigration,
  type SqliteSchemaDatabase
} from '../sqlite/sqlite-schema-write-floor'
import type { SQLInputValue, SQLOutputValue } from 'node:sqlite'
import type { GitLabTriageEvent } from './gitlab-triage-event'

export const GITLAB_RECEIPT_MIGRATION = {
  raisesWriteFloor: true,
  sql: `
    CREATE TABLE IF NOT EXISTS gitlab_bindings (
      hook_id TEXT PRIMARY KEY NOT NULL,
      instance_url TEXT NOT NULL,
      project_id INTEGER NOT NULL,
      bot_user_id INTEGER NOT NULL,
      webhook_digest TEXT NOT NULL UNIQUE,
      sealed_project_token TEXT NOT NULL,
      UNIQUE (instance_url, project_id)
    );
    CREATE TABLE IF NOT EXISTS gitlab_inbox (
      sequence INTEGER PRIMARY KEY,
      hook_id TEXT NOT NULL REFERENCES gitlab_bindings(hook_id),
      delivery_id TEXT NOT NULL,
      received_at INTEGER NOT NULL,
      event TEXT NOT NULL,
      UNIQUE (hook_id, delivery_id)
    );
    CREATE INDEX IF NOT EXISTS gitlab_inbox_by_binding
      ON gitlab_inbox(hook_id, sequence DESC);
  `
}

const bindingInfo = lazyZodSchema(() =>
  z.object({
    hookId: z.string(),
    instanceUrl: z.string(),
    projectId: z.number().int().positive(),
    botUserId: z.number().int().positive()
  })
)
const bindingRow = lazyZodSchema(() =>
  bindingInfo.extend({ webhookDigest: z.string().regex(/^[0-9a-f]{64}$/) })
)
export type Binding = z.infer<typeof bindingRow>

const BINDING_COLUMNS =
  'hook_id AS hookId, instance_url AS instanceUrl, project_id AS projectId, bot_user_id AS botUserId'

type ReceiptDatabase = Omit<SqliteSchemaDatabase, 'prepare'> & {
  close(): void
  prepare(sql: string): {
    get(...params: SQLInputValue[]): Record<string, SQLOutputValue> | undefined
    run(...params: SQLInputValue[]): { changes: number | bigint }
    all(...params: SQLInputValue[]): Record<string, SQLOutputValue>[]
  }
}

export class GitLabProjectReceipts<Database extends ReceiptDatabase> {
  constructor(
    protected readonly db: Database,
    migrations: readonly SqliteMigration[],
    protect?: () => void
  ) {
    try {
      protect?.()
      if (migrateSqliteSchema(this.db, migrations) === 'read-only') {
        throw new Error('GitLab storage requires a newer Orca version to open its database')
      }
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  protected saveProject(binding: Omit<Binding, 'hookId'> & { sealedProjectToken: string }) {
    const row = this.db
      .prepare(`
        INSERT INTO gitlab_bindings(
          hook_id, instance_url, project_id, bot_user_id, webhook_digest, sealed_project_token
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(instance_url, project_id) DO UPDATE SET
          bot_user_id=excluded.bot_user_id, webhook_digest=excluded.webhook_digest,
          sealed_project_token=excluded.sealed_project_token
        RETURNING ${BINDING_COLUMNS}
      `)
      .get(
        randomBytes(16).toString('base64url'),
        binding.instanceUrl,
        binding.projectId,
        binding.botUserId,
        binding.webhookDigest,
        binding.sealedProjectToken
      )
    return bindingInfo.parse(row)
  }

  binding(hookId: string): Binding | undefined {
    const row = this.db
      .prepare(`
      SELECT ${BINDING_COLUMNS}, webhook_digest AS webhookDigest
      FROM gitlab_bindings WHERE hook_id=?
    `)
      .get(hookId)
    return row ? bindingRow.parse(row) : undefined
  }

  bindings(): unknown[] {
    return this.db
      .prepare(`
      SELECT ${BINDING_COLUMNS} FROM gitlab_bindings ORDER BY instance_url, project_id
    `)
      .all()
  }

  enqueue(
    binding: Binding,
    deliveryId: string,
    event: GitLabTriageEvent
  ): 'stored' | 'changed-binding' | 'conflict' {
    const serialized = JSON.stringify(event)
    const result = this.db
      .prepare(`
      INSERT INTO gitlab_inbox(hook_id, delivery_id, received_at, event)
      SELECT hook_id, ?, ?, ? FROM gitlab_bindings
      WHERE hook_id=? AND webhook_digest=? AND bot_user_id=?
      ON CONFLICT(hook_id, delivery_id) DO NOTHING
    `)
      .run(
        deliveryId,
        Date.now(),
        serialized,
        binding.hookId,
        binding.webhookDigest,
        binding.botUserId
      )
    if (result.changes !== 0) {
      return 'stored'
    }
    const current = this.binding(binding.hookId)
    if (
      current?.webhookDigest !== binding.webhookDigest ||
      current.botUserId !== binding.botUserId
    ) {
      return 'changed-binding'
    }
    const prior = this.db
      .prepare('SELECT event FROM gitlab_inbox WHERE hook_id=? AND delivery_id=?')
      .get(binding.hookId, deliveryId)
    return prior?.event === serialized ? 'stored' : 'conflict'
  }

  inbox(hookId: string): unknown[] {
    return this.db
      .prepare(`
      SELECT delivery_id AS deliveryId, received_at AS receivedAt, event FROM gitlab_inbox
      WHERE hook_id=? ORDER BY sequence DESC LIMIT 100
    `)
      .all(hookId)
      .map(({ event, ...receipt }) => ({ ...receipt, event: JSON.parse(String(event)) }))
  }

  shrinkMemory(): void {
    this.db.exec('PRAGMA shrink_memory')
  }

  close(): void {
    this.db.close()
  }
}
