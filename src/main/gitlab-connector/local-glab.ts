import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { GitLabApi, GitLabError, instanceUrl, type GitLabRequest } from './api'

export function botGitLabApi(baseUrl: string, signal: AbortSignal): GitLabApi {
  const url = new URL(instanceUrl(baseUrl))
  const request: GitLabRequest = (path, method, body) =>
    new Promise((resolve, reject) => {
      const args = ['api', '--include', '--method', method]
      if (!url.port) {
        args.push('--hostname', url.hostname)
      }
      if (body) {
        args.push('--input', '-')
      }
      args.push(path.slice(1))
      const child = execFile(
        'glab',
        args,
        {
          signal,
          cwd: tmpdir(),
          timeout: 20000,
          maxBuffer: 16 * 1024 * 1024,
          windowsHide: true,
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
        },
        (error, stdout, stderr) => {
          const response = /^HTTP\/\S+ (\d{3})[^\r\n]*\r?\n([\s\S]*?)\r?\n\r?\n([\s\S]*)$/.exec(
            stdout
          )
          if (response && !error) {
            const status = Number(response[1])
            const headers = new Headers()
            for (const row of response[2].split(/\r?\n/)) {
              const colon = row.indexOf(':')
              if (colon > 0) {
                headers.append(row.slice(0, colon), row.slice(colon + 1).trim())
              }
            }
            resolve(new Response(status === 204 ? null : response[3], { status, headers }))
            return
          }
          const rejected = /\(HTTP ([45]\d\d)\)/.exec(stderr)
          if (rejected) {
            resolve(new Response(null, { status: Number(rejected[1]) }))
            return
          }
          reject(
            new GitLabError(
              error?.code === 'ENOENT'
                ? 'Install glab in the bot execution environment.'
                : 'Bot glab could not complete the request. Check its GitLab login and connection.'
            )
          )
        }
      )
      child.stdin?.on('error', () => {})
      child.stdin?.end(body ? JSON.stringify(body) : undefined)
    })
  return new GitLabApi(baseUrl, request)
}
