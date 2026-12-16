import { runProcess } from '@orca/process-host'
import { tmpdir } from 'node:os'
import { isDefinitiveAbsence } from '../../shared/errors/definitive-filesystem-absence'
import { GitLabApi, GitLabError, instanceUrl, type GitLabRequest } from './api'

const requestFailure =
  'Bot glab could not complete the request. Check its GitLab login and connection.'

export function botGitLabApi(baseUrl: string, signal: AbortSignal): GitLabApi {
  const url = new URL(instanceUrl(baseUrl))
  const request: GitLabRequest = async (path, method, body) => {
    const args = ['api', '--include', '--method', method]
    if (!url.port) {
      args.push('--hostname', url.hostname)
    }
    if (body) {
      args.push('--input', '-')
    }
    args.push(path.slice(1))
    const result = await runProcess({
      program: 'glab',
      args,
      signal,
      cwd: tmpdir(),
      input: body ? JSON.stringify(body) : undefined,
      timeoutMs: 20000,
      maxOutputBytes: 16 * 1024 * 1024,
      killOnOutputLimit: true,
      env: {
        ...process.env,
        GITLAB_HOST: url.host,
        GITLAB_REPO: '',
        GLAB_COLOR: 'never',
        GLAB_DEBUG_HTTP: '',
        GLAB_CHECK_UPDATE: 'false',
        GLAB_SEND_TELEMETRY: 'false',
        GLAB_NO_PROMPT: 'true'
      }
    }).catch((error: unknown) => {
      throw new GitLabError(
        isDefinitiveAbsence(error)
          ? 'Install glab in the bot execution environment.'
          : requestFailure
      )
    })
    signal.throwIfAborted()
    if (result.timedOut || result.outputTruncated) {
      throw new GitLabError(requestFailure)
    }
    const response = /^HTTP\/\S+ (\d{3})[^\r\n]*\r?\n([\s\S]*?)\r?\n\r?\n([\s\S]*)$/.exec(
      result.stdout
    )
    if (response && result.code === 0) {
      const status = Number(response[1])
      const headers = new Headers()
      for (const row of response[2].split(/\r?\n/)) {
        const colon = row.indexOf(':')
        if (colon > 0) {
          headers.append(row.slice(0, colon), row.slice(colon + 1).trim())
        }
      }
      return new Response(status === 204 ? null : response[3], { status, headers })
    }
    const rejected = /\(HTTP ([45]\d\d)\)/.exec(result.stderr)
    if (rejected) {
      return new Response(null, { status: Number(rejected[1]) })
    }
    throw new GitLabError(requestFailure)
  }
  return new GitLabApi(baseUrl, request)
}
