const NO_ATTEMPT =
  /^(?:(?:no one|no-one|nobody|none of us) (?:has |have |had )?|(?:i|we|they) (?:have not |haven't |did not |didn't ))(?:yet )?(?:try|tried|retry|retried|attempt|attempted|restart(?:ed)?|cancel(?:l?ed)?|check(?:ed)?|investigat(?:e|ed)|run|ran)\b|^(?:\u5c1a\u672a|\u8fd8\u6ca1(?:\u6709)?|\u672a|\u6ca1\u6709\u4eba|\u65e0\u4eba|\u6211(?:\u4eec)?\u5c1a\u672a|\u6211(?:\u4eec)?\u8fd8\u6ca1(?:\u6709)?)(?:\u5c1d\u8bd5|\u91cd\u8bd5|\u91cd\u542f|\u6392\u67e5|\u68c0\u67e5|\u6267\u884c|\u53d6\u6d88)/i
const UNCERTAIN_ATTEMPT =
  /\b(?:whether|if (?:anyone|someone)|not (?:sure|known|confirmed)|unknown|unconfirmed)\b|\u662f\u5426|\u672a\u786e\u8ba4|\u4e0d\u786e\u5b9a|\u4e0d\u6e05\u695a|\u4e0d\u77e5\u9053|[?\uff1f]/i

const PREVIOUS_ATTEMPTS =
  /\b(?:past|previous|prior|earlier) (?:attempts|actions|retries)\b|(?:\u8fc7\u53bb|\u6b64\u524d|\u4e4b\u524d)\u7684?(?:\u5c1d\u8bd5|\u91cd\u8bd5|\u64cd\u4f5c)/i
const DIAGNOSIS_UNAFFECTED =
  /\b(?:do(?:es)? not|doesn't|don't|will not|won't) (?:affect|change|alter|influence|matter)\b|(?:\u4e0d\u4f1a|\u4e0d)(?:\u5f71\u54cd|\u6539\u53d8|\u51b3\u5b9a)(?:\u4e0b\u4e00\u6b65|\u540e\u7eed)?(?:\u6392\u67e5|\u5ba1\u6279|\u8bca\u65ad)/i
const DIAGNOSIS_DEPENDS_ON_ATTEMPTS =
  /\bwhether\b.{0,80}\b(?:tried|retried|attempted|restarted|cancelled|canceled)\b.{0,80}\b(?:changes?|will change|determines?|affects?|will affect)\b.{0,80}\b(?:investigat\w*|diagnos\w*|check\w*|inspect\w*|approv\w*)\b|\u662f\u5426.{0,24}(?:\u5c1d\u8bd5|\u8bd5\u8fc7|\u91cd\u8bd5).{0,24}(?:\u51b3\u5b9a|\u5f71\u54cd|\u6539\u53d8).{0,24}(?:\u6392\u67e5|\u5ba1\u6279|\u8bca\u65ad|\u5148\u67e5)/i

export function confirmsNoAttempt(text: string): boolean {
  return NO_ATTEMPT.test(text) && !UNCERTAIN_ATTEMPT.test(text)
}

export function explicitAttemptCondition(text: string): boolean | undefined {
  if (
    DIAGNOSIS_UNAFFECTED.test(text) &&
    (PREVIOUS_ATTEMPTS.test(text) || DIAGNOSIS_DEPENDS_ON_ATTEMPTS.test(text))
  ) {
    return false
  }
  if (DIAGNOSIS_DEPENDS_ON_ATTEMPTS.test(text)) {
    return true
  }
  return undefined
}

export function identifiesScopedWorkflowResource(text: string): boolean {
  return (
    /[\w.-]+\/[\w.-]+/.test(text) ||
    /\b(?:publish|submit|export|upload|release|run)\s+[^.!?]{2,65}\s(?:for|from|to|in)\s+[A-Z][\w-]+(?:\s+[A-Z][\w-]+)+\s+with (?:the )?[^.!?]{2,50}\brole\b/.test(
      text
    )
  )
}

const COMPLETED_ACTION =
  /\b(?:i|we|the (?:reporter|operator|user)) (?:already |just |have )?(?:retried|restarted|cleared|reset|reconfigured|signed out|logged out|logged in|ran|executed|checked|tested|opened)\b|(?:\u521a|\u5df2(?:\u7ecf)?)(?:\u6267\u884c\u4e86?|\u9000\u51fa|\u91cd\u65b0\u767b\u5f55|\u91cd\u8bd5|\u91cd\u542f|\u6e05\u9664|\u68c0\u67e5|\u590d\u6d4b)/i
const ACTION_OUTCOME =
  /\b(?:after(?:wards| that)?|but|then)\b.{1,65}\b(?:still|failed|worked|returned|received|observed|got|succeeded)\b|\bstill (?:returns?|returned|fails?|failed|shows?|showed)\b|(?:\u540e|\u7136\u540e|\u4f46|\u4ecd|\u8fd8\u662f).{0,22}(?:\u4ecd\u7136|\u63d0\u793a|\u8fd4\u56de|\u5931\u8d25|\u6210\u529f|\u6062\u590d|\u65e0\u6cd5)/i
const PROPOSED_ACTION =
  /\b(?:if|whether|should|might|plan to|going to)\b|\u662f\u5426|\u5982\u679c|\u51c6\u5907|\u8ba1\u5212|\u5efa\u8bae|[?\uff1f]/i

export function reportsAttemptWithOutcome(text: string): boolean {
  const action = COMPLETED_ACTION.exec(text)
  return (
    action !== null &&
    !PROPOSED_ACTION.test(text.slice(0, action.index + action[0].length)) &&
    ACTION_OUTCOME.test(text.slice(action.index + action[0].length))
  )
}

const HANDOFF_ACCEPTANCE =
  /\b(?:has accepted the handoff|accepted (?:ownership|responsibility|the handoff)|took ownership|has taken ownership|has taken over)\b|(?:\u5df2(?:\u7ecf)?|\u6b63\u5f0f|\u786e\u8ba4)(?:\u63a5\u624b|\u63a5\u7ba1|\u627f\u63a5)/i
const HANDOFF_ACTION =
  /\b(?:next(?: step| action)?|will)\b|\u4e0b\u4e00\u6b65|\u63a5\u4e0b\u6765|\u540e\u7eed/i
const HANDOFF_TRACKER =
  /\b(?:ticket|case|issue|task|incident)\s+(?:#\d+|[A-Z][A-Z0-9]{1,15}-\d+)\b|\/(?:issues|work_items)\/\d+\b|(?:\u5de5\u5355|\u8ddf\u8e2a\u8bb0\u5f55|\u4efb\u52a1)\s*(?:[:\uff1a#]\s*)?(?:[A-Z][A-Z0-9]{1,15}-\d+|\d{2,})\b/

export function documentsAcceptedHandoff(text: string): boolean {
  const acceptance = HANDOFF_ACCEPTANCE.exec(text)
  if (!acceptance || !HANDOFF_ACTION.test(text) || !HANDOFF_TRACKER.test(text)) {
    return false
  }
  const lead = text.slice(Math.max(0, acceptance.index - 24), acceptance.index)
  return !/\b(?:no one|nobody|not|if|whether)\b|\u5c1a\u672a|\u672a|\u5426|\u5982\u679c/i.test(lead)
}

export function documentsWorkaround(text: string): boolean {
  return /\b(?:workaround|as a temporary alternative|use .{2,60} instead)\b|\u7ed5\u8fc7\u65b9\u6848|\u4e34\u65f6\u6539\u7528|\u66ff\u4ee3\u64cd\u4f5c/i.test(
    text
  )
}
