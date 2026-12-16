import { GitLabBotRequest, type GitLabBotResult } from '../../../../shared/bots/gitlab-connector'
import { defineMethod } from '../core'

export const BOT_GITLAB_METHOD = defineMethod({
  name: 'bots.gitlab.connector',
  permission: 'accounts-admin',
  share: 'not-shared',
  params: GitLabBotRequest,
  handler: async (input, { runtime }): Promise<GitLabBotResult> => {
    if (!runtime.bots.list().some((b) => b.id === input.botId && !b.sharedFrom)) {
      return { ok: false, error: 'Bot not available on this host.' }
    }
    const { gitLabHost } = await import('../../../gitlab-connector/runtime')
    const { errorText } = await import('../../../gitlab-connector/api')
    try {
      const host = gitLabHost(runtime)
      const value = await host.command(input)
      if (input.action === 'save' || input.action === 'resume') {
        void host.tick(input.botId)
      }
      return { ok: true, value }
    } catch (error) {
      return { ok: false, error: errorText(error) }
    }
  }
})
