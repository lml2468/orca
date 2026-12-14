import { createHash } from 'node:crypto'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import type { ImMessage } from '../wukong/wukong-connection'

const withinId = lazyZodSchema(() => z.string().trim().min(1).max(256))
const decimalId = lazyZodSchema(() =>
  z
    .string()
    .regex(/^[1-9][0-9]{0,19}$/)
    .refine((value) => value.length < 20 || value <= '18446744073709551615')
)
const id = lazyZodSchema(() => z.union([decimalId, z.number().int().positive()]).transform(String))
const wireMessage = lazyZodSchema(() =>
  z.object({
    message_id: id,
    message_seq: z.number().int().nonnegative(),
    from_uid: withinId,
    channel_type: z.union([z.literal(1), z.literal(2), z.literal(5)]).optional(),
    channel_id: withinId.optional(),
    timestamp: z.number().int().positive(),
    payload: z.record(z.string(), z.unknown())
  })
)
const events = lazyZodSchema(() =>
  z.object({
    status: z.literal(1),
    results: z.array(
      z.object({
        event_id: z.number().int().positive(),
        message: z.unknown().optional(),
        event_type: z.string().optional(),
        event_data: z.record(z.string(), z.unknown()).optional()
      })
    )
  })
)
const payload = lazyZodSchema(() =>
  z.object({
    type: z.union([z.literal(1), z.literal(2), z.literal(14)]),
    content: z.unknown().optional(),
    plain: z.unknown().optional(),
    url: z.unknown().optional(),
    reply: z.unknown().optional(),
    space_id: withinId.optional(),
    mention: z
      .object({
        uids: z.array(z.string()).optional(),
        ais: z.union([z.number(), z.boolean()]).optional(),
        all: z.union([z.number(), z.boolean()]).optional(),
        humans: z.union([z.number(), z.boolean()]).optional()
      })
      .optional()
  })
)
const imageUrl = lazyZodSchema(() => z.string().trim().min(1).max(8192))
const richTextBlocks = lazyZodSchema(() =>
  z
    .array(
      z.object({ type: z.string(), text: z.unknown().optional(), url: z.unknown().optional() })
    )
    .max(128)
)
const quotedMessage = lazyZodSchema(() =>
  z.object({
    from_uid: withinId.optional().catch(undefined),
    payload: z.object({ type: z.literal(1).optional(), content: z.string().trim().min(1) })
  })
)
const quoteTextLimit = 4000
export const octoQuoteSourceSchema = lazyZodSchema(() =>
  z.object({
    message_id: decimalId,
    message_seq: z.number().int().min(1).max(0xffffffff),
    from_uid: withinId,
    payload: z.object({ type: z.literal(1), content: z.string().trim().min(1).max(quoteTextLimit) })
  })
)
export type OctoQuoteSource = z.infer<typeof octoQuoteSourceSchema>
const address = lazyZodSchema(() =>
  z.tuple([z.uuid(), z.union([z.literal(1), z.literal(2), z.literal(5)]), withinId])
)

export type OctoMessage = {
  id: string
  seq: number
  from: string
  channelType: 1 | 2 | 5
  channelId: string
  timestamp: number
  text: string
  spaceId?: string
  mentioned: boolean
  imageUrls?: string[]
  quotePreview?: string
  quotedText?: string
  quotedBy?: string
}
export type OctoAddress = z.infer<typeof address>

export function parseOctoJson(raw: string): unknown {
  // Preserve int64 message IDs before JavaScript rounds them.
  return JSON.parse(
    raw.replace(/"(?:[^"\\]|\\.)*"\s*(?::\s*\d+)?/g, (token) =>
      token.replace(/^("message_id"\s*:\s*)(\d{16,})$/, '$1"$2"')
    )
  )
}

export function parseOctoEvents(value: unknown) {
  return events.parse(value).results
}

export function fromOctoEvent(value: unknown, robotId: string): OctoMessage | null {
  const parsed = wireMessage.safeParse(value)
  if (!parsed.success) {
    return null
  }
  const msg = parsed.data
  const channelType = msg.channel_type ?? 1
  return normalizeOctoMessage(
    {
      messageId: msg.message_id,
      messageSeq: msg.message_seq,
      fromUid: msg.from_uid,
      channelId: channelType === 1 ? msg.from_uid : (msg.channel_id ?? ''),
      channelType,
      timestamp: msg.timestamp,
      payload: msg.payload
    },
    robotId
  )
}

export function normalizeOctoMessage(msg: ImMessage, robotId: string): OctoMessage | null {
  const parsed = payload.safeParse(msg.payload)
  if (
    !parsed.success ||
    !id.safeParse(msg.messageId).success ||
    !withinId.safeParse(msg.fromUid).success ||
    !withinId.safeParse(msg.channelId).success ||
    msg.fromUid === robotId ||
    'actual_sender_uid' in msg.payload ||
    (msg.channelType !== 1 && msg.channelType !== 2 && msg.channelType !== 5)
  ) {
    return null
  }
  const { mention, space_id } = parsed.data
  const body = messageBody(parsed.data)
  if (!body) {
    return null
  }
  const quote = quotedMessage.safeParse(parsed.data.reply)
  return {
    id: msg.messageId,
    seq: msg.messageSeq,
    from: msg.fromUid,
    channelId: msg.channelId,
    channelType: msg.channelType,
    timestamp: msg.timestamp,
    ...body,
    ...(quote.success ? { quotedText: quote.data.payload.content.slice(0, quoteTextLimit) } : {}),
    ...(quote.success && quote.data.from_uid ? { quotedBy: quote.data.from_uid } : {}),
    ...(space_id ? { spaceId: space_id } : {}),
    mentioned: Boolean(
      mention?.uids?.includes(robotId) && !mention.ais && !mention.all && !mention.humans
    )
  }
}

function messageBody(
  data: z.infer<typeof payload>
): Pick<OctoMessage, 'text' | 'imageUrls' | 'quotePreview'> | null {
  let text = typeof data.content === 'string' ? data.content.trim() : ''
  const images: string[] = []
  if (data.type === 2) {
    const image = imageUrl.safeParse(data.url)
    if (!image.success) {
      return null
    }
    images.push(image.data)
  } else if (data.type === 14) {
    const blocks = richTextBlocks.safeParse(data.content)
    if (!blocks.success) {
      return null
    }
    text = blocks.data
      .flatMap((block) =>
        block.type === 'text' && typeof block.text === 'string' ? [block.text] : []
      )
      .join('\n')
      .trim()
    for (const block of blocks.data) {
      if (block.type === 'image' && images.length < 4) {
        const image = imageUrl.safeParse(block.url)
        if (image.success && !images.includes(image.data)) {
          images.push(image.data)
        }
      }
    }
    if (!text && typeof data.plain === 'string') {
      text = data.plain.trim()
    }
  }
  if ((!text && !images.length) || text.length > 32768) {
    return null
  }
  return {
    text: text || '[Image attached]',
    ...(text ? { quotePreview: text.slice(0, quoteTextLimit).toWellFormed() } : {}),
    ...(images.length ? { imageUrls: images } : {})
  }
}

export function octoConversation(
  bindingId: string,
  msg: Pick<OctoMessage, 'channelType' | 'channelId'>
) {
  return {
    source: 'octo' as const,
    externalId: JSON.stringify([bindingId, msg.channelType, msg.channelId])
  }
}

export function octoDeliveryId(bindingId: string, msg: OctoMessage): string {
  return createHash('sha256')
    .update(JSON.stringify([bindingId, msg.channelType, msg.channelId, msg.id]))
    .digest('hex')
}

export function parseOctoAddress(externalId: string): OctoAddress {
  return address.parse(JSON.parse(externalId))
}

export function octoParentGroup(
  msg: Pick<OctoMessage, 'channelType' | 'channelId'>
): string | null {
  if (msg.channelType === 1) {
    return null
  }
  if (msg.channelType === 2) {
    return msg.channelId
  }
  const split = msg.channelId.indexOf('____')
  return split > 0 && split + 4 < msg.channelId.length ? msg.channelId.slice(0, split) : ''
}
