// Negotiates server-supported Adaptive Card profiles, payload limits, and template-ref/v1 reasoning views.
export type OctoCardTemplateRef = {
  id: string
  version: string
}

export type OctoReasoningTemplateCapability = {
  ref: OctoCardTemplateRef
  maxPayloadBytes: number
  hasStopAction: boolean
  hasRetryAction: boolean
}

export type OctoCardCapabilities = {
  interactionEnabled: boolean
  maxPayloadBytes: number
  maxInputTextBytes: number
  reasoningTemplate: OctoReasoningTemplateCapability | null
}

export const DISABLED_OCTO_CARD_CAPABILITIES: OctoCardCapabilities = {
  interactionEnabled: false,
  maxPayloadBytes: 16_384,
  maxInputTextBytes: 4_096,
  reasoningTemplate: null
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

export function parseOctoCardCapabilities(raw: unknown): OctoCardCapabilities {
  if (!isObjectRecord(raw)) {
    return DISABLED_OCTO_CARD_CAPABILITIES
  }
  const enabled = raw.enabled === true || raw.enabled === 1
  if (!enabled || raw.card_version !== '1.5') {
    return DISABLED_OCTO_CARD_CAPABILITIES
  }
  const profiles = stringList(raw.profiles)
  const limits = isObjectRecord(raw.limits) ? raw.limits : {}
  const maxPayloadBytes =
    typeof limits.max_payload_bytes === 'number' &&
    Number.isSafeInteger(limits.max_payload_bytes) &&
    limits.max_payload_bytes > 0
      ? limits.max_payload_bytes
      : 16_384
  const maxInputTextBytes =
    typeof limits.max_input_text_bytes === 'number' &&
    Number.isSafeInteger(limits.max_input_text_bytes) &&
    limits.max_input_text_bytes > 0
      ? limits.max_input_text_bytes
      : 4_096
  const cfg = isObjectRecord(raw.config) ? raw.config : null
  if (!cfg || cfg.card_enabled !== true) {
    return DISABLED_OCTO_CARD_CAPABILITIES
  }
  const interactionEnabled =
    cfg.display_enabled === true && cfg.interaction_enabled === true && profiles.includes('octo/v2')
  let reasoningTemplate: OctoReasoningTemplateCapability | null = null
  const rawRef =
    cfg.reasoning_enabled === true && isObjectRecord(cfg.reasoning_template_ref)
      ? cfg.reasoning_template_ref
      : null
  const templating = isObjectRecord(raw.templating) ? raw.templating : null
  if (
    rawRef &&
    rawRef.id === 'ai.reasoning-process' &&
    typeof rawRef.version === 'string' &&
    rawRef.version.trim() &&
    profiles.includes('octo/v1') &&
    profiles.includes('octo/v2') &&
    templating?.supported === true &&
    templating.wire === 'template-ref/v1' &&
    Array.isArray(templating.templates)
  ) {
    const matched = templating.templates.find(
      (entry): entry is Record<string, unknown> =>
        isObjectRecord(entry) &&
        entry.id === 'ai.reasoning-process' &&
        entry.version === rawRef.version &&
        entry.available !== false
    )
    const views = Array.isArray(matched?.views) ? matched.views : []
    const readView = (name: string) =>
      views.find((v): v is Record<string, unknown> => isObjectRecord(v) && v.name === name)
    const active = readView('active')
    const error = readView('error')
    const result = readView('result')
    if (
      active?.wire_profile === 'octo/v2' &&
      stringList(active.states).includes('reasoning') &&
      stringList(active.states).includes('answering') &&
      error?.wire_profile === 'octo/v2' &&
      stringList(error.states).includes('error') &&
      result?.wire_profile === 'octo/v1' &&
      stringList(result.states).includes('completed') &&
      stringList(result.states).includes('stopped')
    ) {
      reasoningTemplate = {
        ref: { id: 'ai.reasoning-process', version: rawRef.version },
        maxPayloadBytes,
        hasStopAction: stringList(active.submit_actions).includes('reasoning_stop'),
        hasRetryAction: stringList(error.submit_actions).includes('reasoning_retry')
      }
    }
  }
  return { interactionEnabled, maxPayloadBytes, maxInputTextBytes, reasoningTemplate }
}
