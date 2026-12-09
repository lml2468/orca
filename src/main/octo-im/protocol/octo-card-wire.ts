// Validates and normalizes inbound card_action events across HTTP /v1/bot/events and WuKong WS type=6000 frames.
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import type { ImMessage } from '../wukong/wukong-connection'

export const OCTO_BOT_EVENT_SENDER_UID = '__octo_bot_events__'
export const OCTO_WS_CARD_ACTION_TYPE = 6000
const MAX_CARD_ACTION_ENVELOPE_BYTES = 64 * 1024
const MAX_CARD_ACTION_INPUTS_BYTES = 16 * 1024

const withinId = lazyZodSchema(() => z.string().trim().min(1).max(256))
const decimalId = lazyZodSchema(() =>
  z
    .string()
    .regex(/^[1-9][0-9]{0,19}$/)
    .refine((value) => value.length < 20 || value <= '18446744073709551615')
)
const id = lazyZodSchema(() => z.union([decimalId, z.number().int().positive()]).transform(String))

const cardActionDataSchema = lazyZodSchema(() =>
  z.object({
    message_id: id,
    channel_id: withinId,
    channel_type: z.union([z.literal(1), z.literal(2), z.literal(5)]),
    operator_uid: withinId,
    action_id: z.string().trim().min(1).max(128),
    inputs: z.record(z.string(), z.unknown()).optional(),
    data: z.record(z.string(), z.unknown()).optional(),
    space_id: withinId.optional(),
    acted_at: z.number().int().nonnegative().optional()
  })
)

export type OctoCardAction = {
  eventId: string
  messageId: string
  channelType: 1 | 2 | 5
  channelId: string
  operatorUid: string
  actionId: string
  inputs: Record<string, unknown>
  data?: Record<string, unknown>
  spaceId?: string
  actedAt?: number
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function boundedJsonBytes(value: unknown, maxBytes: number): boolean {
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8') <= maxBytes
  } catch {
    return false
  }
}

export function parseOctoEventCardAction(event: {
  event_id: number | string
  event_type?: string
  event_data?: unknown
}): OctoCardAction | null {
  if (event.event_type !== 'card_action' || !isPlainRecord(event.event_data)) {
    return null
  }
  const eventId = String(event.event_id).trim()
  if (!eventId || eventId.length > 128) {
    return null
  }
  const parsed = cardActionDataSchema.safeParse(event.event_data)
  if (!parsed.success) {
    return null
  }
  const inputs = parsed.data.inputs ?? {}
  if (!isPlainRecord(inputs) || !boundedJsonBytes(inputs, MAX_CARD_ACTION_INPUTS_BYTES)) {
    return null
  }
  return {
    eventId,
    messageId: parsed.data.message_id,
    channelType: parsed.data.channel_type,
    channelId: parsed.data.channel_id,
    operatorUid: parsed.data.operator_uid,
    actionId: parsed.data.action_id,
    inputs,
    ...(parsed.data.data && isPlainRecord(parsed.data.data) ? { data: parsed.data.data } : {}),
    ...(parsed.data.space_id ? { spaceId: parsed.data.space_id } : {}),
    ...(parsed.data.acted_at !== undefined ? { actedAt: parsed.data.acted_at } : {})
  }
}

export function isOctoWsBotEventFrame(msg: ImMessage): boolean {
  return msg.fromUid === OCTO_BOT_EVENT_SENDER_UID || msg.payload.type === OCTO_WS_CARD_ACTION_TYPE
}

export function parseOctoWsCardAction(
  msg: ImMessage,
  robotId: string,
  spaceId: string,
  nowSec = Math.floor(Date.now() / 1000)
): OctoCardAction | null {
  const p = msg.payload
  const issuedAt = p.issued_at
  const expiresAt = p.expires_at
  if (
    msg.fromUid !== OCTO_BOT_EVENT_SENDER_UID ||
    msg.channelType !== 1 ||
    !id.safeParse(msg.messageId).success ||
    p.type !== OCTO_WS_CARD_ACTION_TYPE ||
    p.version !== 1 ||
    p.event_type !== 'card_action' ||
    p.bot_id !== robotId ||
    p.space_id !== spaceId ||
    typeof p.event_id !== 'string' ||
    !p.event_id.trim() ||
    p.event_id.length > 128 ||
    typeof issuedAt !== 'number' ||
    typeof expiresAt !== 'number' ||
    !Number.isSafeInteger(issuedAt) ||
    !Number.isSafeInteger(expiresAt) ||
    issuedAt < 0 ||
    issuedAt > nowSec + 30 ||
    expiresAt <= nowSec ||
    expiresAt <= issuedAt ||
    expiresAt - issuedAt > 300 ||
    !isPlainRecord(p.event_data) ||
    !boundedJsonBytes(p, MAX_CARD_ACTION_ENVELOPE_BYTES)
  ) {
    return null
  }
  return parseOctoEventCardAction({
    event_id: p.event_id,
    event_type: 'card_action',
    // Pin inner space_id to the verified outer envelope so an untrusted inner field cannot spoof tenant scope.
    event_data: { ...p.event_data, space_id: spaceId }
  })
}
