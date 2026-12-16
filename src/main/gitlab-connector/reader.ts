import { GitLabApi, GitLabError, instanceUrl } from './api'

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
  return new GitLabApi(baseUrl, (path, method) => {
    if (method !== 'GET') {
      throw new GitLabError('The polling credential is read-only.')
    }
    return request(root + path, {
      method,
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
      headers: { 'PRIVATE-TOKEN': token, Accept: 'application/json' }
    })
  })
}
