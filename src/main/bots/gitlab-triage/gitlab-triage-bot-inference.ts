import { OWNER_ACTS_FOR } from '../../../shared/bots/bot-acts-for'
import { waitForPromiseWithSignal } from '../../../shared/concurrency/abort-signal-reason'
import type { Bot } from '../../../shared/bot-types'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { botTurns, runtimeBotAutomationSessions } from '../bot-automation-sessions'
import { requireStructuredHost } from '../bot-chat-session'
import { watchBotTurnEnds } from '../bot-run-turn-watch'
import { botStartOptions } from '../bot-start-options'
import type { GitLabIssueStageInput } from './gitlab-issue-evidence'
import { analyzeGitLabIssueStages } from './gitlab-issue-extraction'
import { gitLabTriageSessionId, type GitLabIssueInference } from './gitlab-issue-inference'

function readReply(message: string): unknown {
  const text = message.trim().replace(/^\x60\x60\x60(?:json)?\s*\n([\s\S]*?)\n\x60\x60\x60$/i, '$1')
  if (text.length > 12_000) {
    return null
  }
  try {
    const reply: unknown = JSON.parse(text)
    return reply
  } catch {
    return null
  }
}

export function gitLabTriageBotInference(runtime: OrcaRuntimeService) {
  return (botId: string) => {
    const bot = runtime.bots.enabled()
      ? runtime.bots.list().find((entry) => entry.id === botId && !entry.paused)
      : undefined
    if (!bot) {
      return null
    }
    return {
      launch: {
        agent: bot.agent,
        options: botStartOptions(() => runtime.requireStore().getSettings(), bot, true)
      },
      assess: (input: GitLabIssueStageInput, signal: AbortSignal, active: () => boolean) =>
        assessWithBot(runtime, bot, input, signal, active)
    }
  }
}

export type GitLabTriageBotInference = ReturnType<typeof gitLabTriageBotInference>

async function assessWithBot(
  runtime: OrcaRuntimeService,
  bot: Bot,
  input: GitLabIssueStageInput,
  signal: AbortSignal,
  active: () => boolean
) {
  const host = await requireStructuredHost(runtime)
  const sessions = runtimeBotAutomationSessions(runtime, { refuseDuringShutdown: true })
  const sessionId = gitLabTriageSessionId()
  let opened = false
  const infer: GitLabIssueInference = async ({ messages, format, maxTokens }, requestSignal) => {
    const turnSignal = AbortSignal.any([requestSignal, AbortSignal.timeout(90_000)])
    const wanted = () => !turnSignal.aborted && active()
    const checkStart = () => {
      turnSignal.throwIfAborted()
      if (!active()) {
        throw new Error('GitLab triage Bot is paused or unavailable')
      }
    }
    checkStart()
    const text = [
      ...messages.map((message) => message.content),
      `Return only a JSON object that matches the following schema. Limit the reply to ${maxTokens} tokens.`,
      JSON.stringify(format)
    ].join('\n\n')
    const watch = watchBotTurnEnds(host)
    try {
      const sending = opened
        ? sessions.sendToSession(bot, sessionId, text, { beforeDelivery: wanted })
        : sessions.startConversation(bot, {
            sessionId,
            title: `GitLab Issue #${input.context.issue.iid} triage`,
            text,
            actsFor: { actsFor: [...OWNER_ACTS_FOR] },
            beforeFirstMessage: checkStart,
            beforeDelivery: wanted
          })
      opened = true
      const sent = await waitForPromiseWithSignal(sending, turnSignal)
      const ended = await waitForPromiseWithSignal(watch.next(sent), turnSignal)
      if (!('outcome' in ended) || ended.outcome !== 'success') {
        throw new Error('GitLab triage Bot did not complete the assessment turn')
      }
      return readReply(ended.message)
    } finally {
      watch.dispose()
    }
  }
  try {
    return await analyzeGitLabIssueStages(infer, input, signal, active)
  } finally {
    if (opened) {
      if (botTurns.running(sessionId)) {
        await botTurns.stop(sessionId, AbortSignal.timeout(10_000)).catch(() => undefined)
      }
      await sessions.release(sessionId)
    }
  }
}
