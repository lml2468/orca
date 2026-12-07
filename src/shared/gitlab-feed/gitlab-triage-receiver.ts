import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { parseGitLabTriageEvent, type GitLabTriageEvent } from './gitlab-triage-event'
import type { Binding } from './gitlab-project-receipts'

type ReceiptOutcome = 'stored' | 'changed-binding' | 'conflict'
type ReceiptStore = {
  binding(hookId: string): Binding | undefined | Promise<Binding | undefined>
  enqueue(
    binding: Binding,
    deliveryId: string,
    event: GitLabTriageEvent
  ): ReceiptOutcome | Promise<ReceiptOutcome>
}

export const GITLAB_TRIAGE_HOOK_PREFIX = '/gitlab/triage/hooks/'
const MAX_BODY_BYTES = 2 * 1024 * 1024
const TOKEN_HEADER = 'x-gitlab-token'
const DELIVERY_KEY = /^[a-zA-Z0-9._-]{1,128}$/

export function gitLabTriageSecretDigest(secret: string): string {
  return createHash('sha256').update(secret).digest('hex')
}

async function readPayload(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) {
      return undefined
    }
    chunks.push(chunk)
  }
  try {
    const payload: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return payload
  } catch {
    return null
  }
}

async function receive(
  store: ReceiptStore,
  request: IncomingMessage,
  committed: boolean
): Promise<number> {
  const route = request.url ?? ''
  const hookId = route.slice(GITLAB_TRIAGE_HOOK_PREFIX.length)
  if (!route.startsWith(GITLAB_TRIAGE_HOOK_PREFIX) || !/^[a-zA-Z0-9_-]{22}$/.test(hookId)) {
    return 404
  }
  if (request.method !== 'POST') {
    return 405
  }
  if (!committed) {
    return 503
  }
  const binding = await store.binding(hookId)
  const tokens = request.headersDistinct[TOKEN_HEADER]
  if (
    !binding ||
    tokens?.length !== 1 ||
    !timingSafeEqual(
      Buffer.from(binding.webhookDigest, 'hex'),
      Buffer.from(gitLabTriageSecretDigest(tokens[0]!), 'hex')
    )
  ) {
    return 401
  }
  const kinds = request.headersDistinct['x-gitlab-event']
  const keys = request.headersDistinct['webhook-id'] ?? request.headersDistinct['idempotency-key']
  if (kinds?.length !== 1 || keys?.length !== 1 || !DELIVERY_KEY.test(keys[0]!)) {
    return 400
  }
  if (Number(request.headers['content-length']) > MAX_BODY_BYTES) {
    return 413
  }
  const payload = await readPayload(request)
  if (payload === undefined) {
    return 413
  }
  if (payload === null) {
    return 400
  }
  const event = parseGitLabTriageEvent(kinds[0]!, payload, binding.projectId, binding.botUserId)
  if (event === 'ignore') {
    return 204
  }
  if (event === 'invalid' || event === 'wrong-project') {
    return event === 'invalid' ? 400 : 403
  }
  const outcome = await store.enqueue(binding, keys[0]!, event)
  return outcome === 'stored' ? 200 : outcome === 'changed-binding' ? 401 : 409
}

export async function startGitLabTriageReceiver(
  store: ReceiptStore,
  options: {
    host: string
    port: number
    wake?: () => void
    health?: () => object
    read?: (request: IncomingMessage, response: ServerResponse) => void
  }
) {
  let admitting = false
  const server = createServer(
    { headersTimeout: 10_000, requestTimeout: 15_000, connectionsCheckingInterval: 1_000 },
    (request, response) => {
      if (options.health && request.method === 'GET' && request.url === '/health') {
        response.writeHead(admitting ? 200 : 503, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify(options.health()))
        return
      }
      if (admitting && request.method === 'GET' && options.read) {
        options.read(request, response)
        return
      }
      const finish = (status: number): void => {
        if (status === 200) {
          options.wake?.()
        }
        if (!response.destroyed) {
          response.writeHead(status, { Connection: 'close' })
          response.end()
        }
      }
      void receive(store, request, admitting).then(finish, () => finish(503))
    }
  )
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port, options.host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  return {
    admit: () => {
      admitting = true
      options.wake?.()
    },
    port: typeof address === 'object' && address ? address.port : options.port,
    stop: async () => {
      admitting = false
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    }
  }
}
