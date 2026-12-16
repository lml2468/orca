import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { z } from 'zod'

export class GitLabError extends Error {
  constructor(
    message: string,
    readonly retryAfter?: number
  ) {
    super(message)
  }
}

export function errorText(error: unknown): string {
  return error instanceof GitLabError
    ? error.message
    : 'Could not poll GitLab. Check the network and TLS certificate.'
}

export function instanceUrl(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new GitLabError('Enter the full HTTPS address of your GitLab instance.')
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /%2f|%5c/i.test(url.pathname)
  ) {
    throw new GitLabError('Use HTTPS without credentials, query or fragment.')
  }
  return url.origin + url.pathname.replace(/\/+$/, '')
}

const id = lazyZodSchema(() => z.number().int().positive())
const user = lazyZodSchema(() =>
  z.object({ id, username: z.string().min(1), bot: z.boolean().optional() })
)
const project = lazyZodSchema(() =>
  z.object({
    id,
    path_with_namespace: z.string().min(1),
    visibility: z.literal('private'),
    archived: z.literal(false)
  })
)
const item = lazyZodSchema(() =>
  z.object({
    iid: id,
    project_id: id,
    state: z.string(),
    author: z.object({ id }).nullish(),
    created_at: z.string().datetime({ offset: true }),
    updated_at: z.string().datetime({ offset: true })
  })
)
const sha = lazyZodSchema(() => z.string().regex(/^[0-9a-f]{40,64}$/))
const mr = lazyZodSchema(() =>
  item.extend({
    draft: z.boolean(),
    sha: sha.nullable(),
    source_project_id: id.nullable(),
    target_project_id: id,
    target_branch: z.string()
  })
)
export type GitLabScope = {
  baseUrl: string
  projectId: number
  project: string
  userId: number
  username: string
}

type GitLabRequest = (path: string) => Promise<Response>

const PAGE = 100
export class GitLabApi {
  private readonly baseUrl: string
  constructor(
    baseUrl: string,
    private readonly request: GitLabRequest
  ) {
    this.baseUrl = instanceUrl(baseUrl)
  }

  private async call<T>(schema: z.ZodType<T>, path: string) {
    const response = await this.request(path)
    if (!response.ok) {
      const status = response.status
      const retry = Number(response.headers.get('retry-after'))
      throw new GitLabError(
        status === 401
          ? 'GitLab rejected the token.'
          : status === 403
            ? 'GitLab denied access. Check the project role and API scope.'
            : status === 404
              ? 'GitLab could not find the project or resource.'
              : `GitLab request failed (HTTP ${status}).`,
        status === 429 ? Math.max(60, Number.isFinite(retry) ? retry : 60) * 1000 : undefined
      )
    }
    const parsed = schema.safeParse(response.status === 204 ? undefined : await response.json())
    if (!parsed.success) {
      throw new GitLabError(
        'Unexpected GitLab data. Check the instance version, project visibility and response fields.'
      )
    }
    return { data: parsed.data, next: response.headers.get('x-next-page') }
  }
  private async list<T>(schema: z.ZodType<T>, path: string, params: Record<string, string> = {}) {
    const entries: T[] = []
    for (let page = 1; page <= 100; page++) {
      const query = new URLSearchParams({ ...params, per_page: String(PAGE), page: String(page) })
      const { data, next } = await this.call(z.array(schema), `${path}?${query.toString()}`)
      entries.push(...data)
      if (next && Number(next) !== page + 1) {
        throw new GitLabError('GitLab returned an inconsistent page sequence.')
      }
      if (next === '' || (next === null && data.length < PAGE)) {
        return entries
      }
    }
    throw new GitLabError('Too many pages. The checkpoint has not advanced.')
  }
  async verify(ref: string): Promise<GitLabScope> {
    if (
      !/^(?:[\w.-]+\/)*[\w.-]+$/.test(ref) ||
      ref.split('/').some((p) => p === '.' || p === '..')
    ) {
      throw new GitLabError('Enter a numeric project ID or namespace/project path.')
    }
    const { data: p } = await this.call(project, `/projects/${encodeURIComponent(ref)}`)
    const { data: u } = await this.call(user, '/user')
    if (
      u.bot === false ||
      !u.username.startsWith(`project_${p.id}_bot_`) ||
      u.username.endsWith('_bot_')
    ) {
      throw new GitLabError('Use a project access token created in this private project.')
    }
    return {
      baseUrl: this.baseUrl,
      project: p.path_with_namespace,
      projectId: p.id,
      userId: u.id,
      username: u.username
    }
  }
  async check(scope: GitLabScope) {
    const current = await this.verify(String(scope.projectId))
    if (
      current.project !== scope.project ||
      current.userId !== scope.userId ||
      current.projectId !== scope.projectId
    ) {
      throw new GitLabError('Project or bot identity changed. Reconnect GitLab.')
    }
  }
  issues(p: number, params: Record<string, string>) {
    return this.list(
      item.extend({ confidential: z.boolean(), issue_type: z.string().optional() }),
      `/projects/${p}/issues`,
      { ...params, issue_type: 'issue' }
    )
  }
  mrs(p: number, params: Record<string, string>) {
    return this.list(mr, `/projects/${p}/merge_requests`, params)
  }
}

export function gitLabReader(
  baseUrl: string,
  token: string,
  signal: AbortSignal,
  request: typeof fetch = fetch
): GitLabApi {
  if (!token || /\s/.test(token)) {
    throw new GitLabError('Enter a project access token.')
  }
  const root = `${instanceUrl(baseUrl)}/api/v4`
  return new GitLabApi(baseUrl, (path) =>
    request(root + path, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
      headers: { 'PRIVATE-TOKEN': token, Accept: 'application/json' }
    })
  )
}
