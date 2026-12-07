import type { IncomingMessage, ServerResponse } from 'node:http'
import { GITLAB_PROJECT_FEED_PATH } from '../../../../src/shared/gitlab-feed/gitlab-project-contract'
import type { GitLabProjectFeed } from './project-feed'
import {
  GitLabTriageReadError,
  readGitLabIssueSnapshot
} from '../../../../src/shared/gitlab-feed/gitlab-project-reads'
import { openOrcadSecret } from '../../../../src/shared/credentials/orcad-secret-sealing'

function reply(response: ServerResponse, status: number, body?: object): void {
  if (!response.destroyed) {
    response.writeHead(status, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      Connection: 'close'
    })
    response.end(body === undefined ? undefined : JSON.stringify(body))
  }
}

function id(raw: string | null): number | null {
  const value = Number(raw)
  return raw && /^\d+$/.test(raw) && Number.isSafeInteger(value) ? value : null
}

export function serveGitLabProjectReads(store: GitLabProjectFeed, key: Buffer) {
  async function read(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '', 'http://localhost')
    const [streamId, route, iid, ...extra] = url.pathname.slice(GITLAB_PROJECT_FEED_PATH.length).split('/')
    if (!url.pathname.startsWith(GITLAB_PROJECT_FEED_PATH) || !/^[a-zA-Z0-9_-]{22}$/.test(streamId) || extra.length) {
      return reply(response, 404)
    }
    const headers = request.headersDistinct.authorization
    const token = headers?.length === 1 && /^Bearer ([!-~]{32,512})$/.exec(headers[0])
    const project = token ? store.authorize(streamId, token[1]) : null
    if (!project || !token) {
      return reply(response, 401)
    }
    const identity = { streamId, projectId: project.projectId }
    if (route === 'events' && iid === undefined) {
      const after = id(url.searchParams.get('after') ?? '0')
      const delivery = url.searchParams.get('afterDelivery')
      if (after === null || (delivery !== null && !/^[a-zA-Z0-9._-]{1,128}$/.test(delivery))) {
        return reply(response, 400)
      }
      if (!store.hasCheckpoint(streamId, after, delivery)) {
        return reply(response, 409, { error: 'checkpoint_mismatch' })
      }
      return reply(response, 200, { ...identity, deliveries: store.deliveries(streamId, after) })
    }
    const issueIid = id(iid ?? null)
    if (route !== 'issues' || !issueIid) {
      return reply(response, 404)
    }
    const note = url.searchParams.get('note')
    const noteId = id(note)
    if (note !== null && !noteId) {
      return reply(response, 400)
    }
    const evidence = await readGitLabIssueSnapshot(
      { ...project, token: openOrcadSecret(key, Buffer.from(project.sealedProjectToken, 'base64')) },
      noteId ? { kind: 'note', issueIid, noteId } : { kind: 'issue', issueIid, action: 'update' },
      AbortSignal.timeout(35_000)
    )
    if (store.authorize(streamId, token[1])?.sealedProjectToken !== project.sealedProjectToken) {
      return reply(response, 401)
    }
    reply(response, 200, { ...identity, evidence })
  }
  return (request: IncomingMessage, response: ServerResponse): void => {
    void read(request, response).catch((error: unknown) => {
      const forbidden =
        error instanceof GitLabTriageReadError && (error.status === 401 || error.status === 403)
      reply(response, forbidden ? 403 : 503)
    })
  }
}
