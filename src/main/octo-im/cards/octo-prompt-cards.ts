// Adaptive Card 1.5 builders, draft-preserving validation re-renders, and settlement views for approvals and questions.
import {
  RICH_PROMPT_ANSWER_MAX_BYTES,
  type RichApprovalPrompt,
  type RichQuestionPrompt
} from '../../external-conversations/external-conversation-rich-prompts'
import {
  clampCardRunes,
  escapeOctoMarkdownTextBlock,
  normalizeOctoPlainCardField
} from './octo-card-text'
import {
  OCTO_PROMPT_CANCEL_ACTION_ID,
  OCTO_PROMPT_OPTION_ACTION_PREFIX,
  OCTO_PROMPT_SUBMIT_ACTION_ID,
  type OctoPromptCardMeta,
  type OctoQuestionCardMeta,
  type OctoQuestionFieldMeta
} from './octo-prompt-card-decoder'

export {
  OCTO_PROMPT_CANCEL_ACTION_ID,
  OCTO_PROMPT_OPTION_ACTION_PREFIX,
  OCTO_PROMPT_SUBMIT_ACTION_ID,
  decodeOctoPromptCardAction,
  parseOctoPromptCardMeta,
  type DecodedOctoPromptSubmission,
  type OctoApprovalCardMeta,
  type OctoPromptCardMeta,
  type OctoQuestionCardMeta
} from './octo-prompt-card-decoder'

export type OctoPromptCardLimits = {
  maxPayloadBytes?: number
  maxInputTextBytes?: number
}

function fitsInteractiveEnvelope(card: Record<string, unknown>, maxPayloadBytes: number): boolean {
  const envelope = {
    type: 17,
    profile: 'octo/v2',
    card_version: '1.5',
    card,
    card_seq: 1
  }
  return Buffer.byteLength(JSON.stringify(envelope), 'utf8') <= maxPayloadBytes
}

function renderQuestionCardFromMeta(
  questions: readonly OctoQuestionFieldMeta[],
  maxInputBytes: number,
  draftInputs?: Record<string, unknown>,
  validationNotice?: string
): Record<string, unknown> {
  const body: Record<string, unknown>[] = [
    { type: 'TextBlock', text: '执行需要你的回答', weight: 'Bolder', wrap: true }
  ]
  if (validationNotice) {
    body.push({
      type: 'TextBlock',
      text: escapeOctoMarkdownTextBlock(validationNotice, 200),
      color: 'Attention',
      wrap: true
    })
  }
  const inputMaxChars = Math.min(2000, Math.max(64, maxInputBytes))
  for (const [index, question] of questions.entries()) {
    const prefix = questions.length > 1 ? `${index + 1}. ` : ''
    body.push({
      type: 'TextBlock',
      text: escapeOctoMarkdownTextBlock(`${prefix}${question.question}`, 400, {
        preserveNewlines: true
      }),
      wrap: true
    })
    if (question.options.length > 0) {
      const draftChoice = draftInputs?.[`q_${index}`]
      body.push({
        type: 'Input.ChoiceSet',
        id: `q_${index}`,
        isMultiSelect: question.multiSelect,
        style: question.multiSelect ? 'expanded' : 'compact',
        ...(typeof draftChoice === 'string' && draftChoice.length > 0
          ? { value: clampCardRunes(draftChoice, 120) }
          : {}),
        choices: question.options.map((option, optIndex) => ({
          title: normalizeOctoPlainCardField(
            [option.label, option.description].filter(Boolean).join(' — '),
            120
          ),
          value: String(optIndex)
        }))
      })
    }
    if (question.acceptsFreeText) {
      const draftOther = draftInputs?.[`other_${index}`]
      body.push({
        type: 'Input.Text',
        id: `other_${index}`,
        label: question.options.length > 0 ? '补充或自定义回答（可选）' : '请输入回答',
        isMultiline: question.multiline,
        maxLength: inputMaxChars,
        ...(typeof draftOther === 'string' && draftOther.length > 0
          ? { value: clampCardRunes(draftOther, inputMaxChars) }
          : {}),
        ...(question.placeholder
          ? { placeholder: normalizeOctoPlainCardField(question.placeholder, 100) }
          : {})
      })
    }
  }
  return {
    type: 'AdaptiveCard',
    version: '1.5',
    body,
    actions: [
      { type: 'Action.Submit', id: OCTO_PROMPT_SUBMIT_ACTION_ID, title: '提交回答' },
      { type: 'Action.Submit', id: OCTO_PROMPT_CANCEL_ACTION_ID, title: '取消本轮' }
    ]
  }
}

export function buildOctoPromptCard(
  prompt: RichApprovalPrompt | RichQuestionPrompt,
  limits: number | OctoPromptCardLimits = {}
): { card: Record<string, unknown>; meta: OctoPromptCardMeta } | null {
  const maxPayloadBytes = typeof limits === 'number' ? limits : (limits.maxPayloadBytes ?? 16_384)
  const maxInputBytes = Math.min(
    RICH_PROMPT_ANSWER_MAX_BYTES,
    typeof limits === 'number'
      ? RICH_PROMPT_ANSWER_MAX_BYTES
      : (limits.maxInputTextBytes ?? RICH_PROMPT_ANSWER_MAX_BYTES)
  )

  if (prompt.kind === 'approval') {
    if (prompt.options.length === 0 || prompt.options.length > 8) {
      return null
    }
    // Store plain unescaped title in meta so settlement escapes it exactly once.
    const title = `权限确认：${normalizeOctoPlainCardField(prompt.tool, 64)}`
    const body: Record<string, unknown>[] = [
      { type: 'TextBlock', text: '执行需要权限确认', weight: 'Bolder', wrap: true },
      { type: 'TextBlock', text: escapeOctoMarkdownTextBlock(prompt.tool, 160), wrap: true }
    ]
    if (prompt.summary) {
      body.push({
        type: 'TextBlock',
        text: escapeOctoMarkdownTextBlock(prompt.summary, 600, { preserveNewlines: true }),
        isSubtle: true,
        wrap: true
      })
    }
    const actions = prompt.options.map((option, index) => ({
      type: 'Action.Submit',
      id: `${OCTO_PROMPT_OPTION_ACTION_PREFIX}${index}`,
      title: normalizeOctoPlainCardField(option.label, 40, { fallback: `选项 ${index + 1}` })
    }))
    const card: Record<string, unknown> = {
      type: 'AdaptiveCard',
      version: '1.5',
      body,
      actions
    }
    if (!fitsInteractiveEnvelope(card, maxPayloadBytes)) {
      return null
    }
    return {
      card,
      meta: {
        kind: 'approval',
        promptId: prompt.promptId,
        title,
        options: prompt.options.map(({ id, label }) => ({ id, label }))
      }
    }
  }

  if (prompt.questions.length === 0 || prompt.questions.length > 6) {
    return null
  }
  const metaQuestions: OctoQuestionFieldMeta[] = []
  for (const question of prompt.questions) {
    if (question.options.length > 20) {
      return null
    }
    const heading = [question.header, question.question].filter(Boolean).join('：')
    const acceptsFreeText = Boolean(question.freeTextQuestionId) || question.options.length === 0
    metaQuestions.push({
      id: question.id,
      question: normalizeOctoPlainCardField(heading, 400, {
        preserveNewlines: true,
        fallback: '问题'
      }),
      multiSelect: Boolean(question.multiSelect),
      acceptsFreeText,
      allowEmpty: question.freeTextInput?.allowEmpty === true,
      skippable: question.skippable === true,
      multiline: question.freeTextInput?.multiline !== false,
      ...(question.freeTextInput?.placeholder
        ? { placeholder: normalizeOctoPlainCardField(question.freeTextInput.placeholder, 100) }
        : {}),
      options: question.options.map(({ id, label, description }) => ({
        id,
        label,
        ...(description ? { description } : {})
      }))
    })
  }
  const card = renderQuestionCardFromMeta(metaQuestions, maxInputBytes)
  if (!fitsInteractiveEnvelope(card, maxPayloadBytes)) {
    return null
  }
  const firstHeading = metaQuestions[0]?.question ?? '信息确认'
  return {
    card,
    meta: {
      kind: 'question',
      promptId: prompt.promptId,
      title: `提问确认：${normalizeOctoPlainCardField(firstHeading, 48)}`,
      maxInputBytes,
      questions: metaQuestions
    }
  }
}

export function buildIncompleteOctoQuestionCard(
  meta: OctoQuestionCardMeta,
  draftInputs: Record<string, unknown>,
  missingQuestions: readonly number[],
  maxPayloadBytes = 16_384
): Record<string, unknown> | null {
  const notice =
    meta.questions.length > 1
      ? `请先完成第 ${missingQuestions.join('、')} 题后再点击“提交回答”。`
      : '请先选择或填写回答后再点击“提交回答”。'
  const card = renderQuestionCardFromMeta(meta.questions, meta.maxInputBytes, draftInputs, notice)
  return fitsInteractiveEnvelope(card, maxPayloadBytes) ? card : null
}

export function buildSettledOctoPromptCard(
  meta: OctoPromptCardMeta,
  summary: string
): Record<string, unknown> {
  return {
    type: 'AdaptiveCard',
    version: '1.5',
    body: [
      {
        type: 'TextBlock',
        text: escapeOctoMarkdownTextBlock(meta.title, 120),
        weight: 'Bolder',
        wrap: true
      },
      {
        type: 'TextBlock',
        text: escapeOctoMarkdownTextBlock(summary, 500, { preserveNewlines: true }),
        isSubtle: true,
        wrap: true
      }
    ]
  }
}
