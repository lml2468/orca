import { randomUUID } from 'node:crypto'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { botTurns, runtimeBotAutomationSessions } from '../bots/bot-automation-sessions'
import { watchBotTurnEnds } from '../bots/bot-run-turn-watch'
import { requireStructuredHostUnlessShuttingDown } from '../bots/bot-structured-host'
import { startWithinLimit, watchBackgroundRun, awaitRunEnd } from '../bots/bot-background-run'
import { systemBackgroundRunPower } from '../bots/bot-background-run-power'
import { gitLabHosts as hosts } from './registry'
import type { GitLabAnalyze } from './analysis'
import { GitLabError } from './api'
import { GitLabHost } from './service'
import { GITLAB_SESSION_PREFIX } from './session'

function active(runtime: OrcaRuntimeService, botId: string) {
  return runtime.bots.enabled()
    ? runtime.bots.list().find((b) => b.id === botId && !b.paused && !b.sharedFrom)
    : undefined
}

function analyze(runtime: OrcaRuntimeService, botId: string): GitLabAnalyze {
  return async (text, title, signal) => {
    const bot = active(runtime, botId)
    if (!bot) {
      throw new GitLabError('The bot is unavailable.')
    }
    const sessionId = GITLAB_SESSION_PREFIX + randomUUID()
    const sessions = runtimeBotAutomationSessions(runtime, { refuseDuringShutdown: true })
    const watch = watchBackgroundRun(systemBackgroundRunPower(), sessionId)
    const stopTurn = () => botTurns.stop(sessionId)
    const abort = () => {
      void stopTurn().catch(() => undefined)
    }
    signal.addEventListener('abort', abort, { once: true })
    const allowed = (): boolean =>
      !signal.aborted && !start.timedOut() && Boolean(active(runtime, botId))
    const start = startWithinLimit(
      watch,
      {
        setup: async () => watchBotTurnEnds(await requireStructuredHostUnlessShuttingDown(runtime)),
        start: () =>
          sessions.startConversation(bot, {
            sessionId,
            text,
            title,
            actsFor: { actsFor: [{ kind: 'unknown' }] },
            run: { quoted: [[0, text.length]] },
            beforeFirstMessage: () => {
              if (!allowed()) {
                throw new GitLabError('Bot paused.')
              }
            },
            beforeDelivery: allowed
          }),
        stopTurn
      },
      300000
    )
    try {
      const ended = await awaitRunEnd(
        watch,
        { stopTurn, turnRunning: botTurns.running },
        sessionId,
        start
      )
      if (ended === 'timed_out' || !('outcome' in ended) || ended.outcome !== 'success') {
        throw new GitLabError('The bot could not finish this analysis.')
      }
      return ended.message
    } finally {
      signal.removeEventListener('abort', abort)
      start.dispose()
      watch.end()
      await sessions.release(sessionId)
    }
  }
}

export function gitLabHost(runtime: OrcaRuntimeService) {
  let service = hosts.get(runtime)
  if (!service) {
    service = new GitLabHost({
      directory: runtime.gitLabDirectory(),
      enabled: (botId) => Boolean(active(runtime, botId)),
      analyze: (botId) => analyze(runtime, botId)
    })
    hosts.set(runtime, service)
  }
  return service
}
