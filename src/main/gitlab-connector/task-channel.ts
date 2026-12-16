import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { GitLabError } from './api'
import { gitLabTaskSchema, type Binding, type GitLabTask, type Job } from './state'

export const GITLAB_TASK_URL = 'ORCA_GITLAB_TASK_URL'
export const GITLAB_TASK_TOKEN = 'ORCA_GITLAB_TASK_TOKEN'

export async function withGitLabTask(
  task: GitLabTask,
  checkpoint: (state: GitLabTask) => void | Promise<void>,
  signal: AbortSignal,
  launch: (env: Record<string, string>) => Promise<void>
): Promise<void> {
  const wireTask = gitLabTaskSchema.parse(task)
  const token = randomBytes(32).toString('hex')
  let claimed = false
  let completed = false
  let checkpointing = false
  const server = createServer({ requestTimeout: 10000 }, (req, res) => {
    const respond = (status: number, body = '') => {
      res
        .writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        .end(body)
    }
    if (signal.aborted || req.headers.authorization !== `Bearer ${token}`) {
      respond(403)
      return
    }
    if (req.method === 'GET' && req.url === '/task' && !claimed) {
      claimed = true
      respond(200, JSON.stringify(wireTask))
      return
    }
    if (
      req.method !== 'POST' ||
      (req.url !== '/checkpoint' && req.url !== '/complete') ||
      !claimed ||
      completed
    ) {
      respond(409)
      return
    }
    void (async () => {
      const chunks: Uint8Array[] = []
      let size = 0
      for await (const part of req) {
        size += part.length
        if (size > 2 * 1024 * 1024) {
          respond(413)
          return
        }
        chunks.push(part)
      }
      if (signal.aborted || completed || checkpointing) {
        respond(409)
        return
      }
      const update = gitLabTaskSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      if (update.id !== wireTask.id) {
        respond(409)
        return
      }
      checkpointing = true
      try {
        await checkpoint(update)
        signal.throwIfAborted()
        completed = req.url === '/complete'
        respond(204)
      } finally {
        checkpointing = false
      }
    })().catch(() => respond(409))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  try {
    const address = server.address()
    if (!address || typeof address === 'string') {
      throw new GitLabError('Could not open the bot GitLab task channel.')
    }
    try {
      await launch({
        [GITLAB_TASK_URL]: `http://127.0.0.1:${address.port}`,
        [GITLAB_TASK_TOKEN]: token
      })
    } catch (error) {
      if (!completed) {
        throw error
      }
    }
    if (!completed) {
      throw new GitLabError('The bot ended without completing its local GitLab task.')
    }
  } finally {
    server.close()
    server.closeAllConnections()
  }
}

export function createGitLabTask(binding: Binding, job: Job): GitLabTask {
  const { iid, kind } = job
  const review = kind === 'mr' ? binding.reviews[iid] : undefined
  const issue = kind === 'issue' ? binding.issues[iid] : undefined
  return gitLabTaskSchema.parse({
    ...binding,
    history: [],
    queue: [job],
    reviews: review ? { [iid]: review } : {},
    issues: issue ? { [iid]: issue } : {},
    triaged: {}
  })
}

export function applyGitLabTask(binding: Binding, job: Job, update: GitLabTask) {
  const { iid, kind } = job
  const next = update.queue[0]
  if (update.queue.length > 1 || (next && (next.iid !== iid || next.kind !== kind))) {
    throw new GitLabError('The local bot returned a different GitLab job.')
  }
  const index = binding.queue.findIndex((entry) => entry.iid === iid && entry.kind === kind)
  if (index !== -1) {
    binding.queue.splice(index, 1)
  }
  if (next) {
    binding.queue.push(next)
  }
  if (kind === 'issue' && update.issues[iid]) {
    binding.issues[iid] = update.issues[iid]
  }
  if (kind === 'mr' && update.reviews[iid]) {
    binding.reviews[iid] = update.reviews[iid]
  }
  binding.history = [
    ...update.history,
    ...binding.history.filter((entry) => !update.history.some((item) => item.id === entry.id))
  ].slice(0, 20)
  binding.writerId = update.writerId
  binding.backoff = update.backoff
  binding.error = update.error
}
