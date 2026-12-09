// Rich multi-question/approval prompt inspection, validation, and durable turn-opener attribution.
import { readConnectorMessageAsker } from '../../shared/connector-message-asker'
import type { ExternalConversationLink } from '../../shared/connectors/external-conversation-link'
import type {
  AgentJournalQuestion,
  AgentJournalRenderItem
} from '../../shared/agent-session/journal/agent-session-journal-types'
import {
  agentSessionPromptQuestions,
  type AgentSessionQuestionAnswer
} from '../../shared/agent-session/requests/prompts/agent-session-question-answer'
import { currentChat, type ConversationChat } from './external-conversation-chat'
import {
  submitChatPromptMutation,
  type ChatPromptMutationPayload
} from './external-conversation-chat-prompts'
import type { ExternalConversationHost } from './external-conversation-host'
import { findLink, type ExternalConversationLinkStore } from './external-conversation-links'
import { refused, type ConversationKey, type Delivery } from './external-conversation-types'

export const RICH_PROMPT_ANSWER_MAX_BYTES = 4096

export type RichApprovalPrompt = {
  kind: 'approval'
  promptId: string
  tool: string
  summary?: string
  options: { id: string; label: string; description?: string }[]
}

export type RichQuestionPrompt = {
  kind: 'question'
  promptId: string
  questions: AgentJournalQuestion[]
}

export type RichUnsupportedPrompt = {
  kind: 'secret' | 'unsupported'
  promptId: string
  tool?: string
  summary?: string
}

export type RichConversationPrompt = RichApprovalPrompt | RichQuestionPrompt | RichUnsupportedPrompt

export type RichPromptAnswer =
  | { kind: 'approval'; optionId: string }
  | { kind: 'question'; answers: AgentSessionQuestionAnswer[] }

const SECRET_FIELD_LABEL =
  /^(?:password|passphrase|api[_ -]?key|secret|access[_ -]?token|private[_ -]?key|client[_ -]?secret)$/i

function isSecretQuestion(question: AgentJournalQuestion): boolean {
  if (question.options.length > 0) {
    return false
  }
  const label = (question.header ?? question.id).trim()
  return SECRET_FIELD_LABEL.test(label)
}

function summarizeQuestions(questions: readonly AgentJournalQuestion[]): string | undefined {
  const summary = questions
    .map((question, index) => {
      const prefix = questions.length > 1 ? `${index + 1}. ` : ''
      const options = question.options.map((option) => `  - ${option.label}`).join('\n')
      return [question.header, `${prefix}${question.question}`, options].filter(Boolean).join('\n')
    })
    .join('\n\n')
    .trim()
  return summary ? summary.slice(0, 1200) : undefined
}

async function locatePendingItem(
  chat: ConversationChat | null,
  link: ExternalConversationLink,
  promptId: string
): Promise<AgentJournalRenderItem | null> {
  if (!chat) {
    return null
  }
  const work = await chat.currentWork(link.sessionId)
  if (work) {
    return work.actionablePrompts().find((item) => item.itemId === promptId) ?? null
  }
  return (
    chat
      .publishedWork(link.sessionId)
      ?.actionablePrompts.find((item) => item.itemId === promptId) ?? null
  )
}

export async function readRichChatPrompt(
  chat: ConversationChat | null,
  link: ExternalConversationLink,
  promptId: string
): Promise<RichConversationPrompt | null> {
  const item = await locatePendingItem(chat, link, promptId)
  if (!item) {
    return null
  }
  const { body } = item
  if (body.kind === 'approval') {
    const tool = body.displayName || body.toolName || body.title
    const summary = [body.description, body.detail, body.blockedPath]
      .filter((part): part is string => Boolean(part && part.trim()))
      .join('\n')
      .trim()
    if (!tool || body.options.length === 0 || body.subject?.kind === 'url') {
      return {
        kind: 'unsupported',
        promptId: item.itemId,
        ...(tool ? { tool } : {}),
        ...(summary ? { summary: summary.slice(0, 1200) } : {})
      }
    }
    return {
      kind: 'approval',
      promptId: item.itemId,
      tool,
      ...(summary ? { summary: summary.slice(0, 1200) } : {}),
      options: body.options.map(({ id, label, description }) => ({
        id,
        label,
        ...(description ? { description } : {})
      }))
    }
  }
  if (body.kind === 'question') {
    const questions = agentSessionPromptQuestions(body)
    if (questions.length === 0) {
      return { kind: 'unsupported', promptId: item.itemId }
    }
    if (questions.some(isSecretQuestion)) {
      return { kind: 'secret', promptId: item.itemId }
    }
    return { kind: 'question', promptId: item.itemId, questions }
  }
  return { kind: 'unsupported', promptId: item.itemId }
}

export function summarizeRichPromptFallback(prompt: RichConversationPrompt): {
  kind: 'secret' | 'approval' | 'question' | 'unsupported'
  tool?: string
  summary?: string
} {
  if (prompt.kind === 'approval') {
    return {
      kind: 'approval',
      tool: prompt.tool,
      ...(prompt.summary ? { summary: prompt.summary } : {})
    }
  }
  if (prompt.kind === 'question') {
    const summary = summarizeQuestions(prompt.questions)
    return { kind: 'question', ...(summary ? { summary } : {}) }
  }
  return prompt
}

function validateQuestionAnswers(
  questions: readonly AgentJournalQuestion[],
  provided: readonly AgentSessionQuestionAnswer[]
): AgentSessionQuestionAnswer[] | null {
  const byId = new Map(provided.map((entry) => [entry.questionId, entry]))
  const normalized: AgentSessionQuestionAnswer[] = []
  for (const question of questions) {
    if (isSecretQuestion(question)) {
      return null
    }
    const answer = byId.get(question.id)
    const allowedOptionIds = new Set(question.options.map((option) => option.id))
    const rawIds = answer?.optionIds ?? []
    if (rawIds.some((id) => !allowedOptionIds.has(id))) {
      return null
    }
    const optionIds = question.multiSelect ? [...new Set(rawIds)] : rawIds.slice(0, 1)
    if (!question.multiSelect && rawIds.length > 1) {
      return null
    }
    const acceptsFreeText = Boolean(question.freeTextQuestionId) || question.options.length === 0
    const rawOther =
      acceptsFreeText && answer?.other !== undefined
        ? question.freeTextInput?.allowEmpty
          ? answer.other
          : answer.other.trim()
        : undefined
    if (
      rawOther !== undefined &&
      Buffer.byteLength(rawOther, 'utf8') > RICH_PROMPT_ANSWER_MAX_BYTES
    ) {
      return null
    }
    const other =
      rawOther !== undefined && (rawOther.length > 0 || question.freeTextInput?.allowEmpty === true)
        ? rawOther
        : undefined
    if (optionIds.length === 0 && other === undefined) {
      if (question.skippable) {
        normalized.push({ questionId: question.id, optionIds: [] })
        continue
      }
      return null
    }
    normalized.push({
      questionId: question.id,
      optionIds,
      ...(other !== undefined ? { other } : {})
    })
  }
  return normalized
}

export async function readRichConversationPrompt(
  host: ExternalConversationHost,
  store: ExternalConversationLinkStore,
  key: ConversationKey,
  promptId: string
): Promise<RichConversationPrompt | null> {
  const found = findLink(store, key)
  return found ? readRichChatPrompt(currentChat(host.chat), found.link, promptId) : null
}

export async function answerRichChatPrompt(
  chat: ConversationChat | null,
  link: ExternalConversationLink,
  promptId: string,
  response: RichPromptAnswer,
  signal: AbortSignal
): Promise<Delivery> {
  const item = await locatePendingItem(chat, link, promptId)
  if (!chat || !item) {
    return refused('prompt_not_pending')
  }
  const target = { itemId: item.itemId, expectedRevision: item.revision }
  let payload: ChatPromptMutationPayload | null = null
  if (response.kind === 'approval' && item.body.kind === 'approval') {
    const { optionId } = response
    if (item.body.options.some((option) => option.id === optionId)) {
      payload = { kind: 'approval', fields: { ...target, optionId } }
    }
  } else if (response.kind === 'question' && item.body.kind === 'question') {
    const answers = validateQuestionAnswers(
      agentSessionPromptQuestions(item.body),
      response.answers
    )
    if (answers) {
      payload = { kind: 'question', fields: { ...target, answers } }
    }
  }
  if (!payload) {
    return refused('option_not_offered')
  }
  return submitChatPromptMutation(chat, link, payload, signal)
}

/** Durable journaled user IDs who opened (or were carried into) the conversation's active turn. */
export function readConversationTurnAskerIds(
  host: ExternalConversationHost,
  store: ExternalConversationLinkStore,
  key: ConversationKey
): string[] {
  const found = findLink(store, key)
  if (!found) {
    return []
  }
  const opener = currentChat(host.chat)?.publishedWork(found.link.sessionId)?.activeTurnOpener
  if (opener?.body.kind !== 'message') {
    return []
  }
  const ids = new Set<string>()
  const primary = readConnectorMessageAsker(opener.body.asker)
  if (primary?.source === key.source) {
    ids.add(primary.userId)
  }
  for (const entry of opener.body.carriedAskers ?? []) {
    const carried = readConnectorMessageAsker(entry)
    if (carried?.source === key.source) {
      ids.add(carried.userId)
    }
  }
  return [...ids]
}
