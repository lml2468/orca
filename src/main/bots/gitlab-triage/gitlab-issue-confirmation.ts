import { z } from 'zod'
import type SyncDatabase from '../../sqlite/sync-database'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { GITLAB_ISSUE_RULES, GITLAB_ISSUE_TYPES } from './gitlab-issue-rules'

const staged = lazyZodSchema(() =>
  z.looseObject({
    status: z.literal('staged'),
    kind: z.enum(GITLAB_ISSUE_TYPES),
    stages: z.array(
      z.looseObject({
        id: z.string(),
        status: z.enum(['ready', 'blocked', 'waiting_for_previous_stage', 'awaiting_confirmation']),
        blockers: z.array(z.unknown()),
        confirmationRevision: z.string().optional()
      })
    )
  })
)

type ConfirmationKey = { botId: string; hookId: string; issueIid: number }

export function projectIssueConfirmations(
  db: SyncDatabase,
  key: ConfirmationKey,
  decision: unknown
) {
  const assessment = staged.safeParse(decision).data
  if (!assessment) {
    return decision
  }
  const confirm = db.prepare(`
    SELECT actor, confirmed_at AS confirmedAt FROM gitlab_bot_confirmations
    WHERE bot_id = ? AND hook_id = ? AND issue_iid = ? AND stage = ? AND revision = ? AND expired_at IS NULL
  `)
  let previousReady = true
  const rule = GITLAB_ISSUE_RULES[assessment.kind]
  return {
    ...assessment,
    stages: assessment.stages.map((stage) => {
      const confirmation = stage.confirmationRevision
        ? confirm.get(key.botId, key.hookId, key.issueIid, stage.id, stage.confirmationRevision)
        : undefined
      const status = !previousReady
        ? 'waiting_for_previous_stage'
        : stage.blockers.length > 0
          ? 'blocked'
          : rule.stages.some(({ id, confirmation: required }) => id === stage.id && required) &&
              !confirmation
            ? 'awaiting_confirmation'
            : 'ready'
      previousReady = status === 'ready'
      return { ...stage, status, ...(status === 'ready' && confirmation ? { confirmation } : {}) }
    })
  }
}

export function expireIssueConfirmations(
  db: SyncDatabase,
  key: ConfirmationKey,
  decision: unknown
) {
  const stages = staged.safeParse(decision).data?.stages ?? []
  const revisions = stages.flatMap(({ id, confirmationRevision }) =>
    confirmationRevision ? [{ id, revision: confirmationRevision }] : []
  )
  db.prepare(`
    UPDATE gitlab_bot_confirmations SET expired_at = ?
    WHERE bot_id = ? AND hook_id = ? AND issue_iid = ? AND expired_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM json_each(?) WHERE value->>'id' = stage AND value->>'revision' = revision
    )
  `).run(Date.now(), key.botId, key.hookId, key.issueIid, JSON.stringify(revisions))
}

export function recordIssueConfirmation(
  db: SyncDatabase,
  key: ConfirmationKey,
  stageId: string,
  revision: string,
  actor: string,
  witness: string
) {
  const row = db
    .prepare(`
    SELECT decision FROM gitlab_bot_results AS result
    LEFT JOIN gitlab_bot_cursors AS cursor USING (bot_id, hook_id)
    WHERE result.bot_id = ? AND result.hook_id = ? AND issue_iid = ? AND witness = ?
      AND cursor.feed_error IS NULL AND NOT EXISTS (
      SELECT 1 FROM gitlab_bot_deliveries AS delivery
      WHERE delivery.bot_id = result.bot_id AND delivery.hook_id = result.hook_id
        AND delivery.issue_iid = result.issue_iid AND delivery.sequence > result.sequence
        AND delivery.state IN ('pending', 'failed')
    )
  `)
    .get(key.botId, key.hookId, key.issueIid, witness)
  if (!row) {
    return false
  }
  const decision: unknown = JSON.parse(String(row.decision))
  const projected = staged.safeParse(projectIssueConfirmations(db, key, decision)).data
  if (
    !projected?.stages.some(
      (stage) =>
        stage.id === stageId &&
        stage.status === 'awaiting_confirmation' &&
        stage.confirmationRevision === revision
    )
  ) {
    return false
  }
  db.prepare(`
    INSERT INTO gitlab_bot_confirmations
      (bot_id, hook_id, issue_iid, stage, revision, actor, confirmed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)

  `).run(key.botId, key.hookId, key.issueIid, stageId, revision, actor, Date.now())
  return true
}

export function readIssueAssessments(
  db: SyncDatabase,
  { botId, hookId }: Omit<ConfirmationKey, 'issueIid'>
) {
  return db
    .prepare(`
    SELECT result.issue_iid AS issueIid, result.delivery_id AS deliveryId,
      evaluated_at AS evaluatedAt, decision, timings,
      CASE WHEN cursor.feed_error IS NOT NULL THEN 'feed_unavailable'
        WHEN EXISTS (
          SELECT 1 FROM gitlab_bot_deliveries AS newer
          WHERE newer.bot_id = result.bot_id AND newer.hook_id = result.hook_id
            AND newer.issue_iid = result.issue_iid AND newer.sequence > result.sequence
            AND newer.state IN ('pending', 'failed')
        ) THEN 'reassessment_required'
        ELSE 'current'
      END AS freshness
    FROM gitlab_bot_results AS result LEFT JOIN gitlab_bot_cursors AS cursor USING (bot_id, hook_id)
    WHERE result.bot_id=? AND result.hook_id=? ORDER BY evaluated_at DESC LIMIT 100
  `)
    .all(botId, hookId)
    .map(({ decision, timings, ...row }) => {
      const parsed: unknown = JSON.parse(String(decision))
      return {
        ...row,
        botId,
        mode: 'dry_run',
        timings: typeof timings === 'string' ? JSON.parse(timings) : null,
        decision:
          row.freshness === 'current'
            ? projectIssueConfirmations(
                db,
                { botId, hookId, issueIid: Number(row.issueIid) },
                parsed
              )
            : null
      }
    })
}
