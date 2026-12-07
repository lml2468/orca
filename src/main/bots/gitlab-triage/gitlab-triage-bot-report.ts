import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { runtimeBotChats } from '../bot-chat-session'
import { runtimeNoteToRun } from '../bot-run-result-note'
import type { GitLabTriageBotConfig } from './gitlab-triage-bot-config'
import type { GitLabIssueStageDecision } from './gitlab-issue-stages'

export function gitLabTriageReportText(
  config: Pick<GitLabTriageBotConfig, 'projectId'>,
  issueIid: number,
  decision: GitLabIssueStageDecision
) {
  const text =
    decision.status === 'staged'
      ? [
          `Issue type: ${decision.kind}`,
          ...decision.stages.map((stage) => `- ${stage.id}: ${stage.status}`),
          ...(decision.commentDraft ? ['', 'Suggested follow-up', decision.commentDraft] : [])
        ].join('\n')
      : 'Needs manual review.'
  return `GitLab project ${config.projectId} · Issue #${issueIid} · Dry run\n\n${text}`
}

export function reportGitLabTriageToBot(runtime: OrcaRuntimeService) {
  const chats = runtimeBotChats(runtime)
  const note = runtimeNoteToRun(runtime)
  return async (config: GitLabTriageBotConfig, deliveryId: string, text: string): Promise<void> => {
    if (
      !runtime.bots.enabled() ||
      !runtime.bots.list().some(({ id, paused }) => id === config.botId && !paused)
    ) {
      throw new Error('The bound GitLab triage Bot is paused or unavailable')
    }
    await note(
      await chats.ensure(config.botId),
      `gitlab-triage:${config.hookId}:${deliveryId}`,
      text
    )
  }
}
