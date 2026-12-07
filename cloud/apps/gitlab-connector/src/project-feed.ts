import { DatabaseSync } from 'node:sqlite'
import { timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { lazyZodSchema } from '../../../../src/shared/schema/lazy-zod-schema'
import {
  GITLAB_RECEIPT_MIGRATION,
  GitLabProjectReceipts,
  type Binding
} from '../../../../src/shared/gitlab-feed/gitlab-project-receipts'
import { gitLabStoredEvent } from '../../../../src/shared/gitlab-feed/gitlab-triage-event'
import { gitLabTriageSecretDigest } from '../../../../src/shared/gitlab-feed/gitlab-triage-receiver'

const MIGRATIONS = [
  GITLAB_RECEIPT_MIGRATION,
  // Versions 2 and 3 belonged to the embedded triage worker. Preserve old volumes and their receipts.
  { raisesWriteFloor: false, sql: '' },
  { raisesWriteFloor: false, sql: '' },
  {
    raisesWriteFloor: true,
    sql: `CREATE TABLE gitlab_project_consumers (
      hook_id TEXT PRIMARY KEY REFERENCES gitlab_bindings(hook_id),
      token_digest TEXT NOT NULL UNIQUE
    )`
  }
]

const consumer = lazyZodSchema(() =>
  z.object({
    projectId: z.number().int().positive(),
    botUserId: z.number().int().positive(),
    instanceUrl: z.string(),
    sealedProjectToken: z.string(),
    tokenDigest: z.string().regex(/^[a-f0-9]{64}$/)
  })
)

export class GitLabProjectFeed extends GitLabProjectReceipts<DatabaseSync> {
  constructor(filename: string, protect?: (filename: string) => void) {
    super(new DatabaseSync(filename, { timeout: 1_000 }), MIGRATIONS, () => protect?.(filename))
  }

  bindProject(
    binding: Omit<Binding, 'hookId'> & { sealedProjectToken: string; consumerToken: string }
  ) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = this.saveProject(binding)
      this.db
        .prepare(`
        INSERT INTO gitlab_project_consumers (hook_id, token_digest) VALUES (?, ?)
        ON CONFLICT(hook_id) DO UPDATE SET token_digest=excluded.token_digest
      `)
        .run(result.hookId, gitLabTriageSecretDigest(binding.consumerToken))
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.db.isTransaction) {
        this.db.exec('ROLLBACK')
      }
      throw error
    }
  }

  authorize(hookId: string, token: string) {
    const row = this.db
      .prepare(`
      SELECT instance_url AS instanceUrl, project_id AS projectId, bot_user_id AS botUserId,
        sealed_project_token AS sealedProjectToken, token_digest AS tokenDigest
      FROM gitlab_bindings JOIN gitlab_project_consumers USING (hook_id) WHERE hook_id=?
    `)
      .get(hookId)
    if (!row) {
      return null
    }
    const project = consumer.parse(row)
    return timingSafeEqual(
      Buffer.from(project.tokenDigest, 'hex'),
      Buffer.from(gitLabTriageSecretDigest(token), 'hex')
    )
      ? project
      : null
  }

  hasCheckpoint(hookId: string, sequence: number, deliveryId: string | null): boolean {
    if (sequence === 0) return deliveryId === null
    const receipt = this.db.prepare(
      'SELECT delivery_id FROM gitlab_inbox WHERE hook_id = ? AND sequence = ?'
    ).get(hookId, sequence)
    return receipt !== undefined && (deliveryId === null || receipt.delivery_id === deliveryId)
  }

  deliveries(hookId: string, after: number) {
    return this.db
      .prepare(`
      SELECT sequence, delivery_id AS deliveryId, event
      FROM gitlab_inbox WHERE hook_id=? AND sequence > ? ORDER BY sequence LIMIT 25
    `)
      .all(hookId, after)
      .map(({ sequence, deliveryId, event }) => ({
        sequence: Number(sequence),
        deliveryId: String(deliveryId),
        event: gitLabStoredEvent.parse(JSON.parse(String(event)))
      }))
  }
}
