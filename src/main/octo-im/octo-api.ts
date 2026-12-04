import { z } from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { readOctoBody, storeOctoImages, uploadOctoAttachment } from './octo-attachments'
import { parseOctoEvents, parseOctoJson, type OctoQuoteSource } from './octo-messages'
import { parseRetryAfterMs } from './octo-retry-after'

const uid = lazyZodSchema(() => z.string().min(1).max(256))
const principal = lazyZodSchema(() =>
  z.object({ bot_uid: uid, bot_name: uid, space_id: uid, owner_uid: uid })
)
const spacePrincipal = lazyZodSchema(() => z.object({ uid, principal_type: z.string() }))
const groupList = lazyZodSchema(() =>
  z.array(z.object({ group_no: uid, space_id: uid })).nullable()
)
const groupMembers = lazyZodSchema(() => z.array(z.object({ uid })).nullable())
const quoteAuthors = lazyZodSchema(() =>
  z.object({ users: z.array(z.object({ uid, name: z.string().trim().min(1).max(256) })) })
)
const receipt = lazyZodSchema(() =>
  z.object({
    message_id: z.union([z.string().regex(/^[1-9][0-9]{0,19}$/), z.number().int().positive()])
  })
)

export class OctoHttpError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs = 0
  ) {
    super(`Octo returned HTTP ${status}`)
  }
}

export type OctoReply =
  | { type: 1; content: string; reply?: OctoQuoteSource & { from_name: string } }
  | { type: 8; url: string; name: string; size: number }

export function octoApiUrl(value: string): string {
  const url = new URL(value.trim())
  const localhost = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (
    (url.protocol !== 'https:' && !(localhost && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('Enter an HTTPS Octo API URL.')
  }
  return url.href.replace(/\/+$/, '')
}

export class OctoApi {
  constructor(
    readonly base: string,
    private readonly token: string,
    private readonly spaceId?: string
  ) {}

  private async request(path: string, signal: AbortSignal, body?: unknown, size = 1024 * 1024) {
    const response = await fetch(this.base + path, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(this.spaceId ? { 'X-Space-ID': this.spaceId } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new OctoHttpError(
        response.status,
        parseRetryAfterMs(response.headers.get('retry-after'))
      )
    }
    const raw = (await readOctoBody(response, size)).toString('utf8')
    return raw ? parseOctoJson(raw) : null
  }

  async verify(signal: AbortSignal) {
    return principal.parse(
      await this.request('/v1/auth/verify-bot', signal, { bot_token: this.token })
    )
  }

  async events(cursor: number, signal: AbortSignal) {
    return parseOctoEvents(
      await this.request('/v1/bot/events', signal, { event_id: cursor, limit: 50 }, 8 * 1024 * 1024)
    )
  }

  async ack(eventId: number, signal: AbortSignal) {
    const ack = await this.request(`/v1/bot/events/${eventId}/ack`, signal, {})
    if (ack && typeof ack === 'object' && 'status' in ack && ack.status === 0) {
      throw new Error('Octo did not acknowledge the event.')
    }
  }

  async heartbeat(signal: AbortSignal): Promise<void> {
    await this.request('/v1/bot/heartbeat', signal, {})
  }

  async typing(channelType: number, channelId: string, signal: AbortSignal): Promise<void> {
    await this.request('/v1/bot/typing', signal, {
      channel_id: channelId,
      channel_type: channelType
    })
  }

  async human(uid: string, space: string, signal: AbortSignal) {
    try {
      const value = await this.request(
        `/v1/bot/space/principals/${encodeURIComponent(uid)}?space_id=${encodeURIComponent(space)}`,
        signal
      )
      const person = spacePrincipal.parse(value)
      return person.uid === uid && person.principal_type === 'human'
    } catch (error) {
      if (error instanceof OctoHttpError && error.status === 404) {
        return false
      }
      throw error
    }
  }

  async group(group: string, space: string, signal: AbortSignal) {
    const rows = groupList.parse(
      await this.request(`/v1/bot/groups?space_id=${encodeURIComponent(space)}`, signal)
    )
    return rows?.some((row) => row.group_no === group && row.space_id === space) ?? false
  }

  async groupMember(group: string, memberId: string, signal: AbortSignal) {
    try {
      const members = groupMembers.parse(
        await this.request(`/v1/bot/groups/${encodeURIComponent(group)}/members`, signal)
      )
      return members?.some((member) => member.uid === memberId) ?? false
    } catch (error) {
      if (error instanceof OctoHttpError && (error.status === 403 || error.status === 404)) {
        return false
      }
      throw error
    }
  }

  async textReply(
    content: string,
    signal: AbortSignal,
    quote?: OctoQuoteSource
  ): Promise<OctoReply> {
    const payload = { type: 1 as const, content }
    if (!quote) {
      return payload
    }
    try {
      const directorySignal = AbortSignal.any([signal, AbortSignal.timeout(2_000)])
      const value = await this.request('/v1/bot/users/batch', directorySignal, {
        uids: [quote.from_uid]
      })
      const author = quoteAuthors
        .safeParse(value)
        .data?.users.find((user) => user.uid === quote.from_uid)
      return author ? { ...payload, reply: { ...quote, from_name: author.name } } : payload
    } catch {
      return payload
    }
  }

  async reply(
    channelType: number,
    channelId: string,
    payload: OctoReply,
    effect: string,
    signal: AbortSignal
  ) {
    const value = await this.request('/v1/bot/sendMessage', signal, {
      channel_id: channelId,
      channel_type: channelType,
      payload,
      client_msg_no: effect
    })
    return String(receipt.parse(value).message_id)
  }

  images(sources: readonly string[], signal: AbortSignal): Promise<string[]> {
    return storeOctoImages(this.base, this.token, sources, signal)
  }

  upload(
    file: { bytes: Buffer; name: string; mime: string },
    signal: AbortSignal
  ): Promise<string> {
    return uploadOctoAttachment(this.base, this.token, file, signal)
  }
}
