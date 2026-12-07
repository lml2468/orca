import type SyncDatabase from '../../sqlite/sync-database'
import type { GitLabTriageBotConfig } from './gitlab-triage-bot-config'

type Assignment = Pick<GitLabTriageBotConfig, 'botId' | 'hookId'>

export function readFeedCheckpoint(db: SyncDatabase, { botId, hookId }: Assignment) {
  const row = db
    .prepare(`
    SELECT cursor.sequence, cursor.feed_error AS feedError, delivery.delivery_id AS deliveryId
    FROM gitlab_bot_cursors AS cursor
    LEFT JOIN gitlab_bot_deliveries AS delivery USING (bot_id, hook_id, sequence)
    WHERE cursor.bot_id = ? AND cursor.hook_id = ?
  `)
    .get(botId, hookId)
  return {
    sequence: Number(row?.sequence ?? 0),
    deliveryId: typeof row?.deliveryId === 'string' ? row.deliveryId : null,
    feedError: typeof row?.feedError === 'string' ? row.feedError : null
  }
}

export function markFeedCheckpoint(
  db: SyncDatabase,
  { botId, hookId }: Assignment,
  sequence: number,
  error: string | null
) {
  if (sequence === 0 && error !== null) {
    db.prepare(`
      INSERT INTO gitlab_bot_cursors (bot_id, hook_id, sequence, feed_error)
      VALUES (?, ?, 0, ?) ON CONFLICT (bot_id, hook_id) DO NOTHING
    `).run(botId, hookId, error)
  }
  db.prepare(`
    UPDATE gitlab_bot_cursors SET feed_error = ?
    WHERE bot_id = ? AND hook_id = ? AND sequence = ? AND feed_error IS NOT ?
  `).run(error, botId, hookId, sequence, error)
}

export function readDeliveryStatus(db: SyncDatabase, { botId, hookId }: Assignment) {
  const pending = db
    .prepare(`
      SELECT COUNT(*) AS count, MIN(accepted_at) AS oldestAt FROM gitlab_bot_deliveries
      WHERE bot_id = ? AND hook_id = ? AND state = 'pending'
    `)
    .get(botId, hookId)
  const failed = db
    .prepare(`
      SELECT sequence, delivery_id AS deliveryId, issue_iid AS issueIid, error, attempts
      FROM gitlab_bot_deliveries WHERE bot_id = ? AND hook_id = ? AND state = 'failed'
      ORDER BY sequence DESC LIMIT 100
    `)
    .all(botId, hookId)
  const notifications = db
    .prepare(`
      SELECT COUNT(*) AS count FROM gitlab_bot_notifications WHERE bot_id = ? AND hook_id = ?
    `)
    .get(botId, hookId)
  return {
    cursor: readFeedCheckpoint(db, { botId, hookId }).sequence,
    feedError:
      db
        .prepare('SELECT feed_error FROM gitlab_bot_cursors WHERE bot_id = ? AND hook_id = ?')
        .get(botId, hookId)?.feed_error ?? null,
    pending: Number(pending?.count ?? 0),
    oldestPendingAt: pending?.oldestAt ?? null,
    notifications: Number(notifications?.count ?? 0),
    failed
  }
}
