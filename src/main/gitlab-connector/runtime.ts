import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { startBotSession } from '../bots/bot-chat-session'
import { requireStructuredHostUnlessShuttingDown } from '../bots/bot-structured-host'
import { gitLabHosts as hosts } from './registry'
import { GitLabError } from './api'
import { GitLabHost, type GitLabHostDeps } from './service'
import { GITLAB_SESSION_PREFIX } from './session'

function active(runtime: OrcaRuntimeService, botId: string) {
  return runtime.bots.enabled()
    ? runtime.bots.list().find((b) => b.id === botId && !b.paused && !b.sharedFrom)
    : undefined
}

function deliver(runtime: OrcaRuntimeService): GitLabHostDeps['deliver'] {
  return async (botId, eventId, text, signal) => {
    const bot = active(runtime, botId)
    if (!bot || signal.aborted) {
      throw new GitLabError('The Bot is unavailable.')
    }
    if (bot.agent !== 'codex' && bot.agent !== 'claude') {
      throw new GitLabError('This GitLab connector requires a Codex or Claude Bot.')
    }
    const sessionId = GITLAB_SESSION_PREFIX + eventId
    const host = await requireStructuredHostUnlessShuttingDown(runtime)
    if (host.deps.store.getConversation(sessionId)) {
      const { journal } = await host.conversation(sessionId)
      // The Host may have stopped after the session committed the event but before dequeue.
      if (await journal.reads.submission(eventId)) {
        return
      }
    }
    await startBotSession(runtime, bot, {
      sessionId,
      message: { text, clientMessageId: eventId },
      background: true,
      userConversationName: 'GitLab event',
      actsFor: { actsFor: [{ kind: 'unknown' }] },
      refuseDuringShutdown: true,
      beforeFirstMessage: () => {
        if (signal.aborted || !active(runtime, botId)) {
          throw new GitLabError('The Bot is unavailable.')
        }
      }
    })
  }
}

export function gitLabHost(runtime: OrcaRuntimeService) {
  let service = hosts.get(runtime)
  if (!service) {
    service = new GitLabHost({
      directory: runtime.gitLabDirectory(),
      enabled: (botId) => Boolean(active(runtime, botId)),
      deliver: deliver(runtime)
    })
    hosts.set(runtime, service)
  }
  return service
}
