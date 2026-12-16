import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { z } from 'zod'
import type { GitLabJobKind } from '../../shared/bots/gitlab-connector'
import { gitLabReviewApi } from './review-api'

export class GitLabError extends Error {
  constructor(
    message: string,
    readonly retryAfter?: number,
    readonly status?: number
  ) {
    super(message)
  }
}

export class RejectedWrite extends GitLabError {}

export function errorText(error: unknown): string {
  return error instanceof GitLabError
    ? error.message
    : 'Could not reach GitLab or run the bot. Check the network, TLS certificate and agent sign-in.'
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
    web_url: z.string().optional(),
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
    updated_at: z.string().datetime({ offset: true }),
    title: z.string()
  })
)
const context = lazyZodSchema(() => item.extend({ description: z.string().nullish() }))
const issue = lazyZodSchema(() =>
  context.extend({
    confidential: z.boolean(),
    issue_type: z.string().optional(),
    assignees: z.array(z.object({ id })).default([]),
    labels: z.array(z.string())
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
const fullMR = lazyZodSchema(() =>
  mr.extend({
    description: z.string().nullish(),
    diff_refs: z.object({ base_sha: sha, start_sha: sha, head_sha: sha }).nullish()
  })
)
const note = lazyZodSchema(() =>
  z.object({
    id,
    author: z.object({ id }),
    body: z.string(),
    updated_at: z.string().optional(),
    system: z.boolean().optional(),
    internal: z.boolean().optional(),
    confidential: z.boolean().optional()
  })
)
const refs = lazyZodSchema(() =>
  z.object({
    id,
    base_commit_sha: sha.nullable(),
    start_commit_sha: sha.nullable(),
    head_commit_sha: sha.nullable()
  })
)
const version = lazyZodSchema(() =>
  refs.extend({
    state: z.string(),
    diffs: z.array(
      z.object({
        old_path: z.string(),
        new_path: z.string(),
        diff: z.string().nullish(),
        too_large: z.boolean().optional(),
        collapsed: z.boolean().optional()
      })
    )
  })
)

export type GitLabNote = z.infer<typeof note>
export type GitLabMR = z.infer<typeof mr>
export type GitLabIssue = z.infer<typeof issue>
export type GitLabDiff = z.infer<typeof version>
export type GitLabDetails = z.infer<typeof fullMR>
export type GitLabScope = {
  baseUrl: string
  projectId: number
  project: string
  userId: number
  username: string
}

export type GitLabRequest = (path: string, method: string, body?: object) => Promise<Response>

const PAGE = 100
export class GitLabApi {
  private readonly baseUrl: string
  constructor(
    baseUrl: string,
    private readonly request: GitLabRequest
  ) {
    this.baseUrl = instanceUrl(baseUrl)
  }

  private async call<T>(schema: z.ZodType<T>, path: string, method = 'GET', body?: object) {
    const response = await this.request(path, method, body)
    if (!response.ok) {
      const status = response.status
      const retry = Number(response.headers.get('retry-after'))
      const ErrorType =
        method !== 'GET' && status >= 400 && status < 500 && status !== 408
          ? RejectedWrite
          : GitLabError
      throw new ErrorType(
        status === 401
          ? 'GitLab rejected the token.'
          : status === 403
            ? 'GitLab denied access. Check the project role and API scope.'
            : status === 404
              ? 'GitLab could not find the project or resource.'
              : `GitLab request failed (HTTP ${status}).`,
        status === 429 ? Math.max(60, Number.isFinite(retry) ? retry : 60) * 1000 : undefined,
        status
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
  async verify(ref: string, verifyWebUrl = false): Promise<GitLabScope> {
    if (
      !/^(?:[\w.-]+\/)*[\w.-]+$/.test(ref) ||
      ref.split('/').some((p) => p === '.' || p === '..')
    ) {
      throw new GitLabError('Enter a numeric project ID or namespace/project path.')
    }
    const { data: p } = await this.call(project, `/projects/${encodeURIComponent(ref)}`)
    if (verifyWebUrl && p.web_url !== `${this.baseUrl}/${p.path_with_namespace}`) {
      throw new GitLabError('The glab API endpoint does not match the connected GitLab instance.')
    }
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
  async issue(p: number, i: number) {
    return (await this.call(issue, `/projects/${p}/issues/${i}`)).data
  }
  async mr(p: number, i: number) {
    return (await this.call(fullMR, `/projects/${p}/merge_requests/${i}`)).data
  }
  async diff(p: number, i: number, current: GitLabDetails) {
    const base = `/projects/${p}/merge_requests/${i}/versions`
    const versions = (await this.call(z.array(refs), `${base}?per_page=1`)).data
    const latest = versions[0]
    if (!latest || !matches(latest, current)) {
      throw new GitLabError('Waiting for GitLab to finish the current diff.')
    }
    const { data } = await this.call(version, `${base}/${latest.id}`)
    if (data.id !== latest.id || !matches(data, current)) {
      throw new GitLabError('The diff changed. Waiting for the new version.')
    }
    return data
  }
  async labels(p: number) {
    return (await this.list(z.object({ name: z.string() }), `/projects/${p}/labels`)).map(
      (l) => l.name
    )
  }
  async addLabels(p: number, i: number, labels: string[]) {
    return (
      await this.call(issue, `/projects/${p}/issues/${i}`, 'PUT', { add_labels: labels.join(',') })
    ).data
  }
  review(p: number, iid: number) {
    return gitLabReviewApi(
      `/projects/${p}/merge_requests/${iid}`,
      this.call.bind(this),
      this.list.bind(this)
    )
  }
  notes(p: number, kind: GitLabJobKind, i: number) {
    const path = `/projects/${p}/${kind === 'issue' ? 'issues' : 'merge_requests'}/${i}/notes`
    return {
      list: () => this.list(note, path),
      post: async (body: string, noteId?: number) =>
        (
          await this.call(note, noteId ? `${path}/${noteId}` : path, noteId ? 'PUT' : 'POST', {
            body
          })
        ).data
    }
  }
}
function matches(v: z.infer<typeof refs>, m: GitLabDetails) {
  return (
    m.sha !== null &&
    m.diff_refs?.head_sha === m.sha &&
    v.head_commit_sha === m.sha &&
    m.diff_refs.base_sha === v.base_commit_sha &&
    m.diff_refs.start_sha === v.start_commit_sha
  )
}
