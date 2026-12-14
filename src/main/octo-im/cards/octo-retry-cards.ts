// Stage C Adaptive Card builders and durable metadata schema for retryable turn failures.
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { escapeOctoMarkdownTextBlock } from './octo-card-text'

export const OCTO_TURN_RETRY_ACTION_ID = 'orca_turn_retry'

export type OctoRetryCardMeta = {
  kind: 'retry'
  errorText: string
  sessionId?: string
  askerUid: string
}

const octoRetryCardMetaSchema = lazyZodSchema(() =>
  z.object({
    kind: z.literal('retry'),
    errorText: z.string(),
    sessionId: z.string().optional(),
    askerUid: z.string()
  })
)

export function parseOctoRetryCardMeta(raw: string): OctoRetryCardMeta | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    return octoRetryCardMetaSchema.safeParse(parsed).data ?? null
  } catch {
    return null
  }
}

function fitsRetryCardEnvelope(card: Record<string, unknown>, maxPayloadBytes: number): boolean {
  const envelope = {
    type: 17,
    profile: 'octo/v2',
    card_version: '1.5',
    card,
    card_seq: 1
  }
  return Buffer.byteLength(JSON.stringify(envelope), 'utf8') <= maxPayloadBytes
}

export function buildOctoRetryErrorCard(
  errorText: string,
  maxPayloadBytes = 16_384
): Record<string, unknown> | null {
  const card: Record<string, unknown> = {
    type: 'AdaptiveCard',
    version: '1.5',
    body: [
      {
        type: 'TextBlock',
        text: '本轮执行未能完成',
        weight: 'Bolder',
        color: 'Attention',
        wrap: true
      },
      {
        type: 'TextBlock',
        text: escapeOctoMarkdownTextBlock(errorText, 1200, { preserveNewlines: true }),
        wrap: true
      }
    ],
    actions: [{ type: 'Action.Submit', id: OCTO_TURN_RETRY_ACTION_ID, title: '重试本轮' }]
  }
  return fitsRetryCardEnvelope(card, maxPayloadBytes) ? card : null
}

export function buildSettledOctoRetryErrorCard(
  errorText: string,
  statusNote: string
): Record<string, unknown> {
  return {
    type: 'AdaptiveCard',
    version: '1.5',
    body: [
      {
        type: 'TextBlock',
        text: '本轮执行未能完成',
        weight: 'Bolder',
        color: 'Attention',
        wrap: true
      },
      {
        type: 'TextBlock',
        text: escapeOctoMarkdownTextBlock(errorText, 1200, { preserveNewlines: true }),
        wrap: true
      },
      {
        type: 'TextBlock',
        text: escapeOctoMarkdownTextBlock(statusNote, 160),
        isSubtle: true,
        wrap: true
      }
    ]
  }
}
