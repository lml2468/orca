import type { BotToolServer } from '../../shared/bot-tools'

export const GITLAB_SESSION_PREFIX = 'gitlab-run-'
export function isGitLabSession(id: string): boolean {
  return id.startsWith(GITLAB_SESSION_PREFIX)
}

export const gitLabSessionTools = new Map<string, BotToolServer>()

export function codexGitLabTaskConfig(name: string): Record<string, unknown> {
  const server = `mcp_servers.${name}`
  return {
    [`${server}.required`]: true,
    [`${server}.enabled_tools`]: ['read', 'submit'],
    [`${server}.tools.read.approval_mode`]: 'approve',
    [`${server}.tools.submit.approval_mode`]: 'approve',
    [`${server}.env_vars`]: ['GLAB_CONFIG_DIR', 'GLAB_CA_CERT', 'SSL_CERT_FILE', 'SSL_CERT_DIR']
  }
}
