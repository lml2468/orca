export const GITLAB_SESSION_PREFIX = 'gitlab-run-'
export function isGitLabSession(id: string): boolean {
  return id.startsWith(GITLAB_SESSION_PREFIX)
}
