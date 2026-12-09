// SQLite persistence and monotonic sequence tracking for interactive and template cards.
import type Database from '../../sqlite/sync-database'

export type OctoCardBindingKind = 'prompt' | 'retry' | 'reasoning'

export type OctoCardBinding = {
  binding: string
  cardMessageId: string
  externalId: string
  channelType: 1 | 2 | 5
  channelId: string
  kind: OctoCardBindingKind
  targetId: string
  allowedUids: string[]
  metaJson: string
  cardSeq: number
  expiresAt: number
}

export const OCTO_CARD_BINDINGS_DDL = `
  CREATE TABLE IF NOT EXISTS octo_card_bindings (
    binding TEXT NOT NULL,
    card_message_id TEXT NOT NULL,
    external_id TEXT NOT NULL,
    channel_type INTEGER NOT NULL,
    channel_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    target_id TEXT NOT NULL,
    allowed_uids TEXT NOT NULL,
    meta_json TEXT NOT NULL,
    card_seq INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY(binding, card_message_id)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS octo_card_bindings_target
    ON octo_card_bindings(binding, kind, target_id);`

function mapOctoCardBindingRow(row: Record<string, unknown> | undefined): OctoCardBinding | null {
  if (!row) {
    return null
  }
  const channelType = Number(row.channel_type)
  if (channelType !== 1 && channelType !== 2 && channelType !== 5) {
    return null
  }
  const kind = String(row.kind)
  if (kind !== 'prompt' && kind !== 'retry' && kind !== 'reasoning') {
    return null
  }
  let allowedUids: string[] = []
  try {
    const parsed: unknown = JSON.parse(String(row.allowed_uids))
    if (Array.isArray(parsed)) {
      allowedUids = parsed.filter((uid): uid is string => typeof uid === 'string')
    }
  } catch {
    allowedUids = []
  }
  return {
    binding: String(row.binding),
    cardMessageId: String(row.card_message_id),
    externalId: String(row.external_id),
    channelType,
    channelId: String(row.channel_id),
    kind,
    targetId: String(row.target_id),
    allowedUids,
    metaJson: String(row.meta_json),
    cardSeq: Number(row.card_seq),
    expiresAt: Number(row.expires_at)
  }
}

export function saveOctoCardBinding(db: Database, entry: OctoCardBinding): void {
  db.prepare(`INSERT INTO octo_card_bindings (
      binding, card_message_id, external_id, channel_type, channel_id,
      kind, target_id, allowed_uids, meta_json, card_seq, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(binding, card_message_id) DO UPDATE SET
      card_seq=MAX(octo_card_bindings.card_seq, excluded.card_seq),
      meta_json=excluded.meta_json,
      expires_at=excluded.expires_at`).run(
    entry.binding,
    entry.cardMessageId,
    entry.externalId,
    entry.channelType,
    entry.channelId,
    entry.kind,
    entry.targetId,
    JSON.stringify(entry.allowedUids),
    entry.metaJson,
    entry.cardSeq,
    entry.expiresAt
  )
}

export function updateOctoCardBindingSeq(
  db: Database,
  binding: string,
  cardMessageId: string,
  cardSeq: number
): void {
  db.prepare(
    'UPDATE octo_card_bindings SET card_seq=MAX(card_seq, ?) WHERE binding=? AND card_message_id=?'
  ).run(cardSeq, binding, cardMessageId)
}

export function getOctoCardBinding(
  db: Database,
  binding: string,
  cardMessageId: string
): OctoCardBinding | null {
  const row = db
    .prepare('SELECT * FROM octo_card_bindings WHERE binding=? AND card_message_id=?')
    .get(binding, cardMessageId)
  return mapOctoCardBindingRow(row)
}

export function findOctoCardBindingsByTarget(
  db: Database,
  binding: string,
  kind: OctoCardBindingKind,
  targetId: string
): OctoCardBinding[] {
  return db
    .prepare('SELECT * FROM octo_card_bindings WHERE binding=? AND kind=? AND target_id=?')
    .all(binding, kind, targetId)
    .flatMap((row) => {
      const mapped = mapOctoCardBindingRow(row)
      return mapped ? [mapped] : []
    })
}

export function listOctoCardBindingsForConversation(
  db: Database,
  binding: string,
  externalId: string,
  kind?: OctoCardBindingKind
): OctoCardBinding[] {
  const rows = kind
    ? db
        .prepare('SELECT * FROM octo_card_bindings WHERE binding=? AND external_id=? AND kind=?')
        .all(binding, externalId, kind)
    : db
        .prepare('SELECT * FROM octo_card_bindings WHERE binding=? AND external_id=?')
        .all(binding, externalId)
  return rows.flatMap((row) => {
    const mapped = mapOctoCardBindingRow(row)
    return mapped ? [mapped] : []
  })
}

export function deleteOctoCardBinding(db: Database, binding: string, cardMessageId: string): void {
  db.prepare('DELETE FROM octo_card_bindings WHERE binding=? AND card_message_id=?').run(
    binding,
    cardMessageId
  )
}

export function pruneOctoCardBindings(db: Database, nowSeconds: number): void {
  db.prepare('DELETE FROM octo_card_bindings WHERE expires_at < ?').run(nowSeconds)
}
