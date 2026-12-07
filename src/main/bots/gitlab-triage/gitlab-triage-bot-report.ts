import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import type { GitLabFeedDelivery } from '../../gitlab/triage/gitlab-project-contract'
import { runtimeBotChats } from '../bot-chat-session'
import { runtimeNoteToRun } from '../bot-run-result-note'
import type { GitLabTriageBotConfig } from './gitlab-triage-bot-config'
import type { GitLabBotDecision } from './gitlab-triage-bot-store'

export function reportGitLabTriageToBot(runtime: OrcaRuntimeService) {
  const chats = runtimeBotChats(runtime)
  const note = runtimeNoteToRun(runtime)
  return async (
    config: GitLabTriageBotConfig,
    delivery: GitLabFeedDelivery,
    { decision }: GitLabBotDecision
  ): Promise<void> => {
    if (
      !runtime.bots.enabled() ||
      !runtime.bots.list().some(({ id, paused }) => id === config.botId && !paused)
    ) {
      return
    }
    const text =
      decision.status === 'staged'
        ? [
            `Issue type: ${decision.kind}`,
            ...decision.stages.map((stage) => `- ${stage.id}: ${stage.status}`),
            ...(decision.commentDraft ? ['', 'Suggested follow-up', decision.commentDraft] : [])
          ].join('\n')
        : 'Needs manual review.'
    await note(
      await chats.ensure(config.botId),
      `gitlab-triage:${config.hookId}:${delivery.deliveryId}`,
      `GitLab project ${config.projectId} · Issue #${delivery.event.issueIid} · Dry run\n\n${text}`
    )
  }
}
