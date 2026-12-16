// Why a connector conversation's agent couldn't do what was asked, from the chat's typed failure facts
// (never its text), in the categories the connectors word.
import {
  readAgentSessionFailureFact,
  type AgentSessionFailureFact,
  type AgentSessionFailureKind
} from '../../shared/agent-session/failures/agent-session-failure'
import type {
  ConnectorFailure,
  ConnectorFailureCategory
} from '../../shared/connectors/connector-cloud-contract'
import { tuiAgentDisplayName } from '../../shared/agent-launch/catalog/tui-agent-display-names'
import { usageLimitModelFamily } from '../../shared/agent-session/failures/agent-session-usage-limit'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { refused, type Delivery } from './external-conversation-types'
import type { AgentJournalSubmission } from '../../shared/agent-session/journal/agent-session-journal-types'
import { queuedHandOffOutcome } from '../native-chat/agent-session-journal/projection/journal-dispatch-settlement'
import type { JournalSqlReads } from '../native-chat/agent-session-journal/journal-sql-reads'
import {
  personStopTookBack,
  stopMayHaveRejected,
  type RejectedSend,
  type SavedStop
} from '../native-chat/agent-session-journal/connector-replies/journal-connector-stop-rule'

// Each a different next step for the owner; any other kind is the agent's own error.
const CATEGORY_OF: Partial<Record<AgentSessionFailureKind, ConnectorFailureCategory>> = {
  notSignedIn: 'signed_out',
  usageLimitReached: 'usage_limit',
  cliMissing: 'not_set_up',
  runtimeNotInstalled: 'not_set_up',
  agentCommandNotRunnable: 'not_set_up',
  claudeAccountFolderMissing: 'not_set_up',
  claudeAccountSetupFailed: 'not_set_up',
  codexSystemHomeMissing: 'not_set_up',
  managedAccountEnvOverride: 'not_set_up',
  managedAccountUnsupported: 'not_set_up',
  botToolsNeedStatusHooks: 'not_set_up',
  botToolsGatewayOutdated: 'not_set_up',
  launchFolderMissing: 'folder_missing',
  providerUnavailable: 'network_or_service',
  contextFull: 'context_full',
  historyTooLarge: 'context_full',
  compactionFailed: 'context_full',
  compactionUnconfirmed: 'context_full',
  modelUnavailable: 'model_unavailable',
  modelNotSelected: 'model_unavailable',
  claudeEffortInvalid: 'model_unavailable',
  conversationOpenInTerminal: 'session_busy_or_locked',
  conversationOpenElsewhere: 'session_busy_or_locked',
  claudeBackgroundSessionOwned: 'session_busy_or_locked',
  queueFull: 'session_busy_or_locked',
  accountSwitchInProgress: 'session_busy_or_locked',
  attachmentInvalid: 'attachment_rejected',
  attachmentUnreadable: 'attachment_rejected',
  emptyMessage: 'attachment_rejected',
  providerSafetyStopped: 'safety_or_policy',
  fullAccessAsRoot: 'safety_or_policy',
  autoPermissionUnavailable: 'safety_or_policy',
  permissionCheckUnavailable: 'safety_or_policy',
  pluginInputRequired: 'safety_or_policy',
  commandUnavailable: 'safety_or_policy',
  commandRefused: 'safety_or_policy',
  providerExited: 'process_exited',
  providerStartFailed: 'process_exited',
  startFailed: 'process_exited',
  restartFailed: 'process_exited',
  hostStopped: 'process_exited',
  launchPreparationFailed: 'process_exited',
  writeFailed: 'process_exited',
  hostRestarted: 'process_exited',
  unconfirmed: 'unconfirmed',
  notDelivered: 'unconfirmed'
}

function resolveConnectorFailureCategory(
  fact: AgentSessionFailureFact | undefined
): ConnectorFailureCategory {
  if (!fact) {
    return 'agent_error'
  }
  if (fact.argumentProblem) {
    return 'model_unavailable'
  }
  if (fact.requestTimeout && (fact.kind === 'startFailed' || fact.kind === 'restartFailed')) {
    return 'network_or_service'
  }
  return CATEGORY_OF[fact.kind] ?? 'agent_error'
}

type StopReadingChat = {
  journalReads(sessionId: string): Promise<Pick<JournalSqlReads, 'latestStop'>>
  deps?: { store?: { getConversation(sessionId: string): { provider?: string } | null } }
}

/** The chat's latest saved Stop; unreadable reads as none, so the send keeps its failure. */
export async function savedStop(chat: StopReadingChat, sessionId: string): Promise<SavedStop> {
  try {
    return (await (await chat.journalReads(sessionId)).latestStop())?.event ?? null
  } catch (error) {
    console.warn('[connectors] could not read the chat’s latest Stop', error)
    return null
  }
}

/** A rejected send's recovered end, failed with why; none while its card waits in the queue
 *  again, whose own run answers its rows. A person's Stop already told its rows when it took the
 *  send back (journal-connector-stop-withdrawal). */
export function rejectedSendVerdict(
  send: AgentJournalSubmission,
  rejectionOf: (send: AgentJournalSubmission) => { failure?: ConnectorFailure }
): { outcome: 'failed'; failure?: ConnectorFailure } | null {
  const queued =
    send.keptAsQueuedMessageId !== undefined ||
    (send.queuedMessageId !== undefined && queuedHandOffOutcome(send) === 'waiting')
  return queued ? null : { outcome: 'failed', ...rejectionOf(send) }
}

export function connectorFailure(
  fact: AgentSessionFailureFact | undefined,
  agent: string,
  sessionId?: string
): ConnectorFailure {
  const agentName = tuiAgentDisplayName(agent)
  const limit = fact?.kind === 'usageLimitReached' ? fact.usageLimit : undefined
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  // A per-model limit names its model from the chat's, so the thread doesn't read it as the account's.
  const model =
    limit?.window === 'weeklyModel' && sessionId
      ? usageLimitModelFamily(
          getStructuredAgentSessionHost()?.deps.store.getConversation(sessionId)?.options?.model
        )
      : undefined
  return {
    category: resolveConnectorFailureCategory(fact),
    ...(agentName ? { agentName } : {}),
    ...(limit ? { usageLimit: model ? { ...limit, model } : limit } : {}),
    ...(timeZone ? { timeZone } : {})
  }
}

/** Why the connector hears a send the chat rejected: stopped for a person's Stop, else why it failed. */
export async function rejectedSendRefusal(
  chat: StopReadingChat,
  link: { sessionId: string; agent: string },
  send: RejectedSend | null | undefined
): Promise<Delivery> {
  // Read just after the rejection, so the latest Stop is the one that could have caused it.
  if (send && stopMayHaveRejected(send)) {
    if (personStopTookBack(send, await savedStop(chat, link.sessionId))) {
      return refused('conversation_cancelled')
    }
  }
  const fact = readAgentSessionFailureFact(send?.rejection)
  const agent = chat.deps?.store?.getConversation(link.sessionId)?.provider ?? link.agent
  return refused('agent_not_reachable', fact && connectorFailure(fact, agent, link.sessionId))
}
