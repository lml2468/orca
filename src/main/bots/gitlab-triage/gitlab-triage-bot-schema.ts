export const GITLAB_BOT_STORAGE_MIGRATIONS = [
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
  },
  {
    raisesWriteFloor: true,
    sql: `
    ALTER TABLE gitlab_bot_results ADD COLUMN sequence INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE gitlab_bot_deliveries (
      bot_id TEXT NOT NULL,
      hook_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      delivery_id TEXT NOT NULL,
      issue_iid INTEGER NOT NULL,
      event TEXT NOT NULL,
      accepted_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      retry_at INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'done', 'failed')),
      error TEXT,
      PRIMARY KEY (bot_id, hook_id, sequence),
      UNIQUE (bot_id, hook_id, delivery_id)
    );
    CREATE INDEX gitlab_bot_pending_deliveries
      ON gitlab_bot_deliveries (bot_id, hook_id, sequence) WHERE state = 'pending';
    CREATE INDEX gitlab_bot_pending_issue_deliveries
      ON gitlab_bot_deliveries (bot_id, hook_id, issue_iid, sequence) WHERE state = 'pending';
    CREATE TABLE gitlab_bot_notifications (
      bot_id TEXT NOT NULL,
      hook_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      delivery_id TEXT NOT NULL,
      body TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      retry_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (bot_id, hook_id, sequence)
    );
    CREATE INDEX gitlab_bot_notification_due
      ON gitlab_bot_notifications (bot_id, hook_id, retry_at, sequence);
    `
  },
  {
    raisesWriteFloor: true,
    sql: `
      CREATE TABLE gitlab_bot_confirmations (
        bot_id TEXT NOT NULL,
        hook_id TEXT NOT NULL,
        issue_iid INTEGER NOT NULL,
        stage TEXT NOT NULL,
        revision TEXT NOT NULL,
        actor TEXT NOT NULL,
        confirmed_at INTEGER NOT NULL,
        expired_at INTEGER
      );
      CREATE UNIQUE INDEX gitlab_bot_active_confirmation ON gitlab_bot_confirmations (
        bot_id, hook_id, issue_iid, stage, revision
      ) WHERE expired_at IS NULL;
      ALTER TABLE gitlab_bot_cursors ADD COLUMN feed_error TEXT;
      ALTER TABLE gitlab_bot_results ADD COLUMN witness TEXT;
    `
  },
  {
    raisesWriteFloor: true,
    sql: 'ALTER TABLE gitlab_bot_results ADD COLUMN timings TEXT'
  }
]
