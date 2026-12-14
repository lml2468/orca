// Durable SQLite store for Octo bindings, inbound message queue, reply receipts, and card state.
import Database from '../../sqlite/sync-database'
import type { OctoBindingView, OctoReplyLocation } from '../../../shared/bots/octo-connector'
import { octoDeliveryId, octoQuoteSourceSchema, type OctoMessage } from '../protocol/octo-messages'
import {
  OCTO_CARD_BINDINGS_DDL,
  deleteOctoCardBinding,
  findOctoCardBindingsByTarget,
  getOctoCardBinding,
  listOctoCardBindingsForConversation,
  pruneOctoCardBindings,
  saveOctoCardBinding,
  updateOctoCardBindingSeq,
  type OctoCardBinding,
  type OctoCardBindingKind
} from './octo-card-binding-sql'

export type { OctoCardBinding, OctoCardBindingKind }

export type OctoBinding = Omit<
  OctoBindingView,
  'connection' | 'uncertainReplies' | 'uncertainReplyLocations'
> & {
  id: string
  botId: string
  notBefore: number
  sealed: string
}

type StoredOctoBinding = Omit<OctoBinding, 'groupUserIds'> & {
  groupUserIds?: string[]
  senders?: string[]
  groups?: string[]
}

export type OctoInboxEntry = {
  deliveryId: string
  message: OctoMessage
  state: 'queued' | 'submitting'
}

export class OctoInboxStore {
  private readonly db: Database

  constructor(path: string) {
    this.db = new Database(path)
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS octo_bindings (
        bot_id TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, identity TEXT NOT NULL UNIQUE, body TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS octo_inbox (
        binding TEXT NOT NULL, delivery_id TEXT NOT NULL, seq INTEGER NOT NULL,
        timestamp INTEGER NOT NULL, body TEXT, state TEXT NOT NULL, source_message_id TEXT,
        source_quote TEXT, asker_uid TEXT,
        PRIMARY KEY(binding, delivery_id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS octo_inbox_pending ON octo_inbox(binding, state, timestamp, seq);
      CREATE TABLE IF NOT EXISTS octo_ignored_events (
        binding TEXT NOT NULL, event_id INTEGER NOT NULL, seen INTEGER NOT NULL,
        PRIMARY KEY(binding, event_id)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS octo_reply_attempts (
        binding TEXT NOT NULL, effect TEXT NOT NULL, state TEXT NOT NULL, receipt TEXT, target TEXT,
        PRIMARY KEY(binding, effect)
      ) WITHOUT ROWID;
      ${OCTO_CARD_BINDINGS_DDL}`)
    const inboxColumns = this.db.prepare('PRAGMA table_info(octo_inbox)').all()
    if (!inboxColumns.some((column) => column.name === 'source_message_id')) {
      this.db.exec('ALTER TABLE octo_inbox ADD COLUMN source_message_id TEXT')
    }
    if (!inboxColumns.some((column) => column.name === 'source_quote')) {
      this.db.exec('ALTER TABLE octo_inbox ADD COLUMN source_quote TEXT')
    }
    if (!inboxColumns.some((column) => column.name === 'asker_uid')) {
      this.db.exec('ALTER TABLE octo_inbox ADD COLUMN asker_uid TEXT')
    }
    const attemptColumns = this.db.prepare('PRAGMA table_info(octo_reply_attempts)').all()
    if (!attemptColumns.some((column) => column.name === 'target')) {
      this.db.exec('ALTER TABLE octo_reply_attempts ADD COLUMN target TEXT')
    }
  }

  bindings(): OctoBinding[] {
    return this.db
      .prepare('SELECT body FROM octo_bindings')
      .all()
      .map((row) => {
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: save() serializes the binding, with older versions using senders and groups.
        const stored = JSON.parse(String(row.body)) as StoredOctoBinding
        const { groupUserIds, senders, groups: _legacyGroups, ...binding } = stored
        return { ...binding, groupUserIds: groupUserIds ?? senders ?? [] }
      })
  }

  save(binding: OctoBinding): void {
    const identity = JSON.stringify([binding.apiUrl, binding.robotId])
    this.db
      .prepare(`INSERT INTO octo_bindings VALUES (?, ?, ?, ?)
      ON CONFLICT(bot_id) DO UPDATE SET id=excluded.id, identity=excluded.identity, body=excluded.body`)
      .run(binding.botId, binding.id, identity, JSON.stringify(binding))
  }

  remove(botId: string): void {
    this.db.prepare('DELETE FROM octo_bindings WHERE bot_id=?').run(botId)
  }

  take(binding: OctoBinding, message: OctoMessage, eligible: boolean): void {
    const { quotePreview, ...body } = message
    const quote =
      eligible && quotePreview
        ? octoQuoteSourceSchema.safeParse({
            message_id: message.id,
            message_seq: message.seq,
            from_uid: message.from,
            payload: { type: 1, content: quotePreview }
          }).data
        : undefined
    this.db
      .prepare(`INSERT OR IGNORE INTO octo_inbox
        (binding, delivery_id, seq, timestamp, body, state, source_message_id, source_quote, asker_uid)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        binding.id,
        octoDeliveryId(binding.id, message),
        message.seq,
        message.timestamp,
        eligible ? JSON.stringify(body) : null,
        eligible ? 'queued' : 'ignored',
        eligible ? message.id : null,
        quote
          ? JSON.stringify({
              spaceId: message.spaceId ?? binding.spaceId,
              channelType: message.channelType,
              channelId: message.channelId,
              quote
            })
          : null,
        eligible ? message.from : null
      )
  }

  replySource(
    binding: Pick<OctoBinding, 'id' | 'spaceId'>,
    deliveryId: string,
    channelType: OctoMessage['channelType'],
    channelId: string
  ) {
    const row = this.db
      .prepare(`SELECT source_message_id, asker_uid, CASE
        WHEN state='accepted' AND json_valid(source_quote)
          AND json_extract(source_quote, '$.spaceId')=?
          AND json_extract(source_quote, '$.channelType')=?
          AND json_extract(source_quote, '$.channelId')=?
        THEN json_extract(source_quote, '$.quote') END AS quote
        FROM octo_inbox WHERE binding=? AND delivery_id=?`)
      .get(binding.spaceId, channelType, channelId, binding.id, deliveryId)
    const askerUid = typeof row?.asker_uid === 'string' && row.asker_uid ? row.asker_uid : undefined
    return {
      messageId: typeof row?.source_message_id === 'string' ? row.source_message_id : undefined,
      ...(askerUid ? { askerUid } : {}),
      quote:
        typeof row?.quote === 'string'
          ? octoQuoteSourceSchema.safeParse(JSON.parse(row.quote)).data
          : undefined
    }
  }

  ignoreEvent(binding: string, eventId: number): void {
    this.db
      .prepare('INSERT OR IGNORE INTO octo_ignored_events VALUES (?, ?, ?)')
      .run(binding, eventId, Math.floor(Date.now() / 1000))
  }

  next(binding: string, blocked: string[] = []): OctoInboxEntry | null {
    const row = this.db
      .prepare(`SELECT delivery_id, body, state FROM octo_inbox
      WHERE binding=? AND state IN ('queued','submitting')
      AND json_array(binding, json_extract(body, '$.channelType'), json_extract(body, '$.channelId'))
        NOT IN (SELECT value FROM json_each(?))
      ORDER BY timestamp,seq,delivery_id LIMIT 1`)
      .get(binding, JSON.stringify(blocked))
    return row
      ? {
          deliveryId: String(row.delivery_id),
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: take() writes the OctoMessage body and settle() only clears terminal bodies.
          message: JSON.parse(String(row.body)) as OctoMessage,
          state: row.state === 'submitting' ? 'submitting' : 'queued'
        }
      : null
  }

  settle(
    binding: string,
    deliveryId: string,
    state: 'submitting' | 'accepted' | 'refused' | 'unknown'
  ): void {
    this.db
      .prepare(`UPDATE octo_inbox SET state=?, body=CASE WHEN ?='submitting' THEN body END,
        source_quote=CASE WHEN ? IN ('submitting','accepted') THEN source_quote END
        WHERE binding=? AND delivery_id=?`)
      .run(state, state, state, binding, deliveryId)
  }

  beginReply(
    binding: string,
    effect: string,
    location?: OctoReplyLocation
  ): 'send' | 'sent' | 'uncertain' | 'refused' {
    const changed = this.db
      .prepare(`INSERT OR IGNORE INTO octo_reply_attempts
        (binding, effect, state, receipt, target) VALUES (?, ?, 'uncertain', NULL, ?)`)
      .run(binding, effect, location ? JSON.stringify(location) : null).changes
    if (changed) {
      return 'send'
    }
    const { state } =
      this.db
        .prepare('SELECT state FROM octo_reply_attempts WHERE binding=? AND effect=?')
        .get(binding, effect) ?? {}
    return state === 'sent' || state === 'refused' ? state : 'uncertain'
  }

  recordReply(
    binding: string,
    effect: string,
    state: 'sent' | 'refused' | 'retry',
    receipt?: string
  ): void {
    if (state === 'retry') {
      this.db
        .prepare('DELETE FROM octo_reply_attempts WHERE binding=? AND effect=?')
        .run(binding, effect)
      return
    }
    this.db
      .prepare('UPDATE octo_reply_attempts SET state=?, receipt=? WHERE binding=? AND effect=?')
      .run(state, receipt ?? null, binding, effect)
    this.db
      .prepare(`UPDATE octo_inbox SET source_quote=NULL WHERE binding=? AND delivery_id=?
        AND source_quote IS NOT NULL`)
      .run(binding, effect)
  }

  replyReceipt(binding: string, effect: string): string | undefined {
    const row = this.db
      .prepare(
        `SELECT receipt FROM octo_reply_attempts WHERE binding=? AND effect=? AND state='sent'`
      )
      .get(binding, effect)
    return typeof row?.receipt === 'string' && row.receipt ? row.receipt : undefined
  }

  saveCardBinding(entry: OctoCardBinding): void {
    saveOctoCardBinding(this.db, entry)
  }

  updateCardBindingSeq(binding: string, cardMessageId: string, cardSeq: number): void {
    updateOctoCardBindingSeq(this.db, binding, cardMessageId, cardSeq)
  }

  getCardBinding(binding: string, cardMessageId: string): OctoCardBinding | null {
    return getOctoCardBinding(this.db, binding, cardMessageId)
  }

  findCardBindingsByTarget(
    binding: string,
    kind: OctoCardBindingKind,
    targetId: string
  ): OctoCardBinding[] {
    return findOctoCardBindingsByTarget(this.db, binding, kind, targetId)
  }

  listCardBindingsForConversation(
    binding: string,
    externalId: string,
    kind?: OctoCardBindingKind
  ): OctoCardBinding[] {
    return listOctoCardBindingsForConversation(this.db, binding, externalId, kind)
  }

  deleteCardBinding(binding: string, cardMessageId: string): void {
    deleteOctoCardBinding(this.db, binding, cardMessageId)
  }

  uncertain(
    binding: string
  ): Pick<OctoBindingView, 'uncertainReplies' | 'uncertainReplyLocations'> {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS count FROM octo_reply_attempts
      WHERE binding=? AND state='uncertain'`)
      .get(binding)
    const locations = this.db
      .prepare(`SELECT DISTINCT json_extract(target, '$.channelId') AS channel,
        json_extract(target, '$.messageId') AS message FROM octo_reply_attempts
        WHERE binding=? AND state='uncertain' AND json_valid(target) LIMIT 10`)
      .all(binding)
      .flatMap(({ channel, message }) =>
        typeof channel === 'string'
          ? [{ channelId: channel, ...(typeof message === 'string' ? { messageId: message } : {}) }]
          : []
      )
    return { uncertainReplies: Number(row?.count ?? 0), uncertainReplyLocations: locations }
  }

  shrinkMemory(): void {
    this.db.exec('PRAGMA shrink_memory')
  }

  dispose(): void {
    this.db.close()
  }

  prune(before: number): void {
    this.db.prepare('DELETE FROM octo_ignored_events WHERE seen < ?').run(before)
    this.db
      .prepare(
        `DELETE FROM octo_inbox WHERE timestamp < ? AND state NOT IN ('queued','submitting')`
      )
      .run(before)
    pruneOctoCardBindings(this.db, Math.floor(Date.now() / 1000))
  }
}
