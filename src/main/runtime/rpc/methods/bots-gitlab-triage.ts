import { timingSafeEqual } from 'node:crypto'
import { BotGitLabTriagePreview } from '../../../../shared/rpc-contract/bots-params'
import { defineMethod, InvalidArgumentError } from '../core'
import { ownerOnly } from './bots-caller-gates'
import {
  gitLabTriageBotConfigurations,
  gitLabTriagePreviewProof
} from '../../../bots/gitlab-triage/gitlab-triage-bot-config'
import { gitLabTriageBotInference } from '../../../bots/gitlab-triage/gitlab-triage-bot-inference'
import { previewGitLabTriage } from '../../../bots/gitlab-triage/gitlab-triage-bot'

export const BOT_GITLAB_TRIAGE_PREVIEW = defineMethod({
  name: 'bots.gitlabTriage.preview',
  permission: 'workspace',
  params: BotGitLabTriagePreview,
  handler: async ({ hookId, issueIid, bindingProof }, context) => {
    if (context.caller?.kind !== 'local-cli') {
      ownerOnly(context, 'Only the owner can preview GitLab triage')
    }
    const configs = await gitLabTriageBotConfigurations(process.env.ORCA_GITLAB_TRIAGE_BOT_CONFIG)
    const config = configs.find((entry) => entry.hookId === hookId)
    if (!config) {
      throw new InvalidArgumentError('Preview requires a GitLab Connector binding on this Host')
    }
    if (
      context.caller?.kind === 'local-cli' &&
      (!bindingProof ||
        !timingSafeEqual(
          Buffer.from(bindingProof, 'hex'),
          Buffer.from(gitLabTriagePreviewProof(config, issueIid), 'hex')
        ))
    ) {
      throw new InvalidArgumentError(
        'Preview requires the same project binding as the running Host'
      )
    }
    return previewGitLabTriage(
      config,
      issueIid,
      AbortSignal.timeout(360_000),
      gitLabTriageBotInference(context.runtime)
    )
  }
})
