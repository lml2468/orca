import { z } from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { parseOctoEvents, parseOctoJson } from './octo-messages'

const uid = lazyZodSchema(() => z.string().min(1).max(256))
const principal = lazyZodSchema(() =>
  z.object({ bot_uid: uid, bot_name: uid, space_id: uid, owner_uid: uid })
)
const spacePrincipal = lazyZodSchema(() => z.object({ uid, principal_type: z.string() }))
const groupList = lazyZodSchema(() =>
  z.array(z.object({ group_no: uid, space_id: uid })).nullable()
)
const receipt = lazyZodSchema(() =>
  z.object({
    message_id: z.union([z.string().regex(/^[1-9][0-9]{0,19}$/), z.number().int().positive()])
  })
)

export class OctoHttpError extends Error {
  constructor(readonly status: number) {
    super(`Octo returned HTTP ${status}`)
  }
}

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
      throw new OctoHttpError(response.status)
    }
    const reader = response.body?.getReader()
    if (!reader) {
      return null
    }
    const chunks: Uint8Array[] = []
    let bytes = 0
    try {
      for (;;) {
        const result = await reader.read()
        if (result.done) {
          break
        }
        bytes += result.value.byteLength
        if (bytes > size) {
          throw new Error('Octo response is too large.')
        }
        chunks.push(result.value)
      }
    } finally {
      if (bytes > size) {
        await reader.cancel()
      }
      reader.releaseLock()
    }
    const raw = Buffer.concat(chunks).toString('utf8')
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

  async reply(
    channelType: number,
    channelId: string,
    text: string,
    effect: string,
    signal: AbortSignal
  ) {
    const value = await this.request('/v1/bot/sendMessage', signal, {
      channel_id: channelId,
      channel_type: channelType,
      payload: { type: 1, content: text },
      client_msg_no: effect
    })
    return String(receipt.parse(value).message_id)
  }
}
