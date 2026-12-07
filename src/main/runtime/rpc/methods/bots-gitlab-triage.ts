import { BotGitLabTriagePreview } from '../../../../shared/rpc-contract/bots-params'
import { defineMethod, InvalidArgumentError } from '../core'
import { ownerOnly } from './bots-caller-gates'
import { gitLabTriageBotConfigurations } from '../../../bots/gitlab-triage/gitlab-triage-bot-config'
import { gitLabTriageBotInference } from '../../../bots/gitlab-triage/gitlab-triage-bot-inference'
import { previewGitLabTriage } from '../../../bots/gitlab-triage/gitlab-triage-bot'

export const BOT_GITLAB_TRIAGE_PREVIEW = defineMethod({
  name: 'bots.gitlabTriage.preview',
  permission: 'workspace',
  params: BotGitLabTriagePreview,
  handler: async ({ hookId, issueIid }, context) => {
    ownerOnly(context, 'Only the owner can preview GitLab triage')
    const configs = gitLabTriageBotConfigurations(process.env.ORCA_GITLAB_TRIAGE_BOT_CONFIG)
    const config = configs.find((entry) => entry.hookId === hookId)
    if (!config) {
      throw new InvalidArgumentError('Preview requires a GitLab Connector binding on this Host')
    }
    return previewGitLabTriage(
      config,
      issueIid,
      AbortSignal.timeout(360_000),
      gitLabTriageBotInference(context.runtime)
    )
  }
})
