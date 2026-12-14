// Durable metadata schema and submission decoder for octo/v2 interactive approval and question cards.
import { z } from 'zod'
import {
  RICH_PROMPT_ANSWER_MAX_BYTES,
  type RichPromptAnswer
} from '../../external-conversations/external-conversation-rich-prompts'
import type { AgentSessionQuestionAnswer } from '../../../shared/agent-session/requests/prompts/agent-session-question-answer'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { normalizeOctoPlainCardField } from './octo-card-text'

export const OCTO_PROMPT_SUBMIT_ACTION_ID = 'orca_prompt_submit'
export const OCTO_PROMPT_CANCEL_ACTION_ID = 'orca_prompt_cancel'
export const OCTO_PROMPT_OPTION_ACTION_PREFIX = 'orca_prompt_opt_'

export type OctoApprovalCardMeta = {
  kind: 'approval'
  promptId: string
  title: string
  options: { id: string; label: string }[]
}

export type OctoQuestionFieldMeta = {
  id: string
  question: string
  multiSelect: boolean
  acceptsFreeText: boolean
  allowEmpty: boolean
  skippable: boolean
  placeholder?: string
  multiline: boolean
  options: { id: string; label: string; description?: string }[]
}

export type OctoQuestionCardMeta = {
  kind: 'question'
  promptId: string
  title: string
  maxInputBytes: number
  questions: OctoQuestionFieldMeta[]
}

export type OctoPromptCardMeta = (OctoApprovalCardMeta | OctoQuestionCardMeta) & {
  sessionId?: string
  turnItemId?: string
  turnId?: number
}

const octoOptionMetaSchema = lazyZodSchema(() =>
  z.object({
    id: z.string(),
    label: z.string(),
    description: z.string().optional()
  })
)

const octoPromptCardMetaSchema = lazyZodSchema(() =>
  z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('approval'),
      promptId: z.string(),
      sessionId: z.string().optional(),
      turnItemId: z.string().optional(),
      turnId: z.number().int().positive().optional(),
      title: z.string(),
      options: z.array(octoOptionMetaSchema)
    }),
    z.object({
      kind: z.literal('question'),
      promptId: z.string(),
      sessionId: z.string().optional(),
      turnItemId: z.string().optional(),
      turnId: z.number().int().positive().optional(),
      title: z.string(),
      maxInputBytes: z.number().int().positive().default(RICH_PROMPT_ANSWER_MAX_BYTES),
      questions: z.array(
        z.object({
          id: z.string(),
          question: z.string(),
          multiSelect: z.boolean(),
          acceptsFreeText: z.boolean(),
          allowEmpty: z.boolean(),
          skippable: z.boolean(),
          placeholder: z.string().optional(),
          multiline: z.boolean().default(true),
          options: z.array(octoOptionMetaSchema)
        })
      )
    })
  ])
)

export function parseOctoPromptCardMeta(raw: string): OctoPromptCardMeta | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    return octoPromptCardMetaSchema.safeParse(parsed).data ?? null
  } catch {
    return null
  }
}

export type DecodedOctoPromptSubmission =
  | { kind: 'cancel' }
  | { kind: 'incomplete'; missingQuestions: number[] }
  | { kind: 'invalid' }
  | { kind: 'answer'; answer: RichPromptAnswer; settledSummary: string }

export function decodeOctoPromptCardAction(
  meta: OctoPromptCardMeta,
  actionId: string,
  inputs: Record<string, unknown>
): DecodedOctoPromptSubmission {
  if (actionId === OCTO_PROMPT_CANCEL_ACTION_ID) {
    return { kind: 'cancel' }
  }
  if (meta.kind === 'approval') {
    if (!actionId.startsWith(OCTO_PROMPT_OPTION_ACTION_PREFIX)) {
      return { kind: 'invalid' }
    }
    const index = Number(actionId.slice(OCTO_PROMPT_OPTION_ACTION_PREFIX.length))
    const option = Number.isInteger(index) && index >= 0 ? meta.options[index] : undefined
    if (!option) {
      return { kind: 'invalid' }
    }
    return {
      kind: 'answer',
      answer: { kind: 'approval', optionId: option.id },
      settledSummary: `已选择：${option.label}`
    }
  }

  if (actionId !== OCTO_PROMPT_SUBMIT_ACTION_ID) {
    return { kind: 'invalid' }
  }
  const byteCap = Math.min(RICH_PROMPT_ANSWER_MAX_BYTES, meta.maxInputBytes)
  const answers: AgentSessionQuestionAnswer[] = []
  const summaries: string[] = []
  const missingQuestions: number[] = []

  for (const [index, question] of meta.questions.entries()) {
    const rawChoice = inputs[`q_${index}`]
    const rawOther = inputs[`other_${index}`]
    if (
      (rawChoice !== undefined && typeof rawChoice !== 'string') ||
      (rawOther !== undefined && typeof rawOther !== 'string')
    ) {
      return { kind: 'invalid' }
    }
    const selectedIndices =
      typeof rawChoice === 'string' && rawChoice.length > 0
        ? (question.multiSelect ? rawChoice.split(',') : [rawChoice]).filter((part) => part !== '')
        : []
    const optionIds: string[] = []
    const selectedLabels: string[] = []
    for (const part of selectedIndices) {
      if (!/^\d+$/.test(part)) {
        return { kind: 'invalid' }
      }
      const opt = question.options[Number(part)]
      if (!opt) {
        return { kind: 'invalid' }
      }
      if (!optionIds.includes(opt.id)) {
        optionIds.push(opt.id)
        selectedLabels.push(opt.label)
      }
    }
    if (!question.multiSelect && optionIds.length > 1) {
      return { kind: 'invalid' }
    }
    const trimmedOther =
      question.acceptsFreeText && typeof rawOther === 'string'
        ? question.allowEmpty
          ? rawOther
          : rawOther.trim()
        : undefined
    if (trimmedOther !== undefined && Buffer.byteLength(trimmedOther, 'utf8') > byteCap) {
      return { kind: 'invalid' }
    }
    const other =
      trimmedOther !== undefined && (trimmedOther.length > 0 || question.allowEmpty)
        ? trimmedOther
        : undefined
    if (optionIds.length === 0 && other === undefined) {
      if (question.skippable) {
        answers.push({ questionId: question.id, optionIds: [] })
        continue
      }
      missingQuestions.push(index + 1)
      continue
    }
    answers.push({
      questionId: question.id,
      optionIds,
      ...(other !== undefined ? { other } : {})
    })
    const display = [
      ...selectedLabels,
      ...(other ? [normalizeOctoPlainCardField(other, 60)] : [])
    ].join('、')
    summaries.push(
      meta.questions.length > 1 ? `${index + 1}. ${display}` : `已提交回答：${display}`
    )
  }

  if (missingQuestions.length > 0) {
    return { kind: 'incomplete', missingQuestions }
  }

  return {
    kind: 'answer',
    answer: { kind: 'question', answers },
    settledSummary:
      meta.questions.length > 1
        ? `已提交回答：\n${summaries.join('\n')}`
        : (summaries[0] ?? '已提交回答')
  }
}
