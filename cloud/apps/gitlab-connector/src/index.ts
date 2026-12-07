import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import {
  gitLabProjectBinding,
  verifyGitLabTriageBinding
} from '../../../../src/shared/gitlab-feed/gitlab-triage-binding'
import {
  GITLAB_TRIAGE_HOOK_PREFIX,
  gitLabTriageSecretDigest,
  startGitLabTriageReceiver
} from '../../../../src/shared/gitlab-feed/gitlab-triage-receiver'
import { GitLabProjectFeed } from './project-feed'
import { sealOrcadSecret } from '../../../../src/shared/credentials/orcad-secret-sealing'
import { serveGitLabProjectReads } from './project-api'

const USAGE = `Usage:
  gitlab-connector serve             Receive webhooks and serve the authorized project feed.
  gitlab-connector bind              Read project binding JSON from stdin.
  gitlab-connector health            Read the local receiver's health.
  gitlab-connector list              List projects.
  gitlab-connector inbox <hook-id>   Read recent stored deliveries.
  gitlab-connector reconcile <hook-id> <issue-iid>
                                    Enqueue a fresh read for a missed change.`

function credentialKey(): Buffer {
  const path = process.env.GITLAB_CONNECTOR_KEY_FILE
  if (!path || !isAbsolute(path)) {
    throw new Error('Set GITLAB_CONNECTOR_KEY_FILE to an absolute path')
  }
  const key = readFileSync(path, 'utf8').trim()
  if (!/^[0-9a-f]{64}$/i.test(key)) {
    throw new Error('The connector key file must contain 32 random bytes in hex')
  }
  return Buffer.from(key, 'hex')
}

function portNumber(): number {
  const port = Number(process.env.GITLAB_CONNECTOR_PORT ?? 8080)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('GITLAB_CONNECTOR_PORT must be an integer from 1 to 65535')
  }
  return port
}

async function readBinding() {
  if (process.stdin.isTTY) {
    throw new Error('Provide the project binding JSON on stdin')
  }
  let bytes = 0
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    bytes += chunk.length
    if (bytes > 64 * 1024) {
      throw new Error('Project binding JSON exceeds 64 KiB')
    }
    chunks.push(chunk)
  }
  let input: unknown
  try {
    input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new Error('Provide valid project binding JSON on stdin')
  }
  const parsed = gitLabProjectBinding.extend({
    consumerToken: z.string().regex(/^[!-~]{32,512}$/)
  }).safeParse(input)
  if (!parsed.success || parsed.data.consumerToken === parsed.data.webhookSecret ||
      parsed.data.consumerToken === parsed.data.projectAccessToken) {
    throw new Error('Provide project binding JSON with separate webhook and consumer secrets')
  }
  return parsed.data
}

async function bindProject(store: GitLabProjectFeed) {
  const key = credentialKey()
  const input = await readBinding()
  const project = await verifyGitLabTriageBinding(input)
  const bound = store.bindProject({
    ...project,
    webhookDigest: gitLabTriageSecretDigest(input.webhookSecret),
    sealedProjectToken: sealOrcadSecret(key, input.projectAccessToken).toString('base64'),
    consumerToken: input.consumerToken
  })
  return { ...bound, callbackPath: `${GITLAB_TRIAGE_HOOK_PREFIX}${bound.hookId}` }
}

async function serve(store: GitLabProjectFeed) {
  const receiver = await startGitLabTriageReceiver(store, {
    host: process.env.GITLAB_CONNECTOR_BIND ?? '127.0.0.1',
    port: portNumber(),
    health: () => ({ receiver: 'ready' }),
    read: serveGitLabProjectReads(store, credentialKey())
  })
  const stopped = new Promise<void>((resolve) => {
    process.once('SIGINT', resolve)
    process.once('SIGTERM', resolve)
  })
  receiver.admit()
  console.log(`GitLab Connector listening on port ${receiver.port}`)
  await stopped
  await receiver.stop()
}

async function health(): Promise<unknown> {
  const response = await fetch(`http://127.0.0.1:${portNumber()}/health`, {
    signal: AbortSignal.timeout(3_000),
    redirect: 'error'
  })
  if (!response.ok) {
    throw new Error(`GitLab Connector receiver returned HTTP ${response.status}`)
  }
  return response.json()
}

async function run(args: string[]): Promise<void> {
  const [command, id, iid] = args
  if (!command || command === '--help') {
    console.log(USAGE)
    return
  }
  if (command === 'health' && args.length === 1) {
    console.log(JSON.stringify(await health()))
    return
  }
  const issueIid = Number(iid)
  const reconcile = command === 'reconcile' && args.length === 3 &&
    id && iid && /^[1-9]\d*$/.test(iid) && Number.isSafeInteger(issueIid)
  if (
    !(['serve', 'bind', 'list'].includes(command) && args.length === 1) &&
    !(command === 'inbox' && id && args.length === 2) && !reconcile
  ) {
    throw new Error(USAGE)
  }
  const dataDir = process.env.GITLAB_CONNECTOR_DATA_DIR
  if (!dataDir || !isAbsolute(dataDir)) {
    throw new Error('Set GITLAB_CONNECTOR_DATA_DIR to an absolute path')
  }
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const store = new GitLabProjectFeed(join(dataDir, 'inbox.sqlite'), (name) => chmodSync(name, 0o600))
  try {
    if (command === 'serve') {
      await serve(store)
    } else if (command === 'bind') {
      console.log(JSON.stringify(await bindProject(store)))
    } else if (command === 'list') {
      console.log(JSON.stringify(store.bindings()))
    } else if (id) {
      const binding = store.binding(id)
      if (!binding) throw new Error('GitLab Connector project binding not found')
      if (reconcile) {
        const deliveryId = randomUUID()
        if (store.enqueue(binding, deliveryId, { kind: 'issue', issueIid, action: 'update' }) !== 'stored') {
          throw new Error('Project binding changed while reconciling')
        }
        console.log(JSON.stringify({ deliveryId, issueIid }))
      } else {
        console.log(JSON.stringify(store.inbox(id)))
      }
    }
  } finally {
    store.close()
  }
}

await run(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'GitLab Connector command failed')
  process.exitCode = 1
})
