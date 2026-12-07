const CAPABILITY_REQUEST =
  /^(?:(?:please|could we|can we|would you|could you)\s+(?:add|introduce|provide|bookmark|pin|add support for))\b|^(?:\u8bf7|\u5efa\u8bae|\u80fd\u5426)?(?:\u65b0\u589e|\u589e\u52a0)\u529f\u80fd/i
const FEATURE_PROPOSAL =
  /^(?:please\s+(?:add|provide|enable|support)|(?:could|can|would)\s+(?:we|you)\s+(?:add|provide|enable|support|bookmark|pin)|(?:i|we)\s+(?:want|would like|hope)\s+to)\b|^(?:\u5e0c\u671b|\u8bf7\u589e\u52a0|\u5efa\u8bae|\u80fd\u5426\u589e\u52a0)/i
const REQUESTED_RESULT = /\bso (?:that )?(?:\w+\s+){1,6}(?:can|could)\s+(?:be\s+)?[a-z]{3,}\b/i
const CURRENT_FRICTION =
  /\b(?:current|currently|existing|today)\b.{0,85}\b(?:makes?|forces?|requires?|prevents?|fails?|resets?|cannot|can't|only|manual|blocked)\b|(?:\u76ee\u524d|\u5f53\u524d|\u73b0\u5728|\u73b0\u6709).{0,60}(?:\u53ea\u80fd|\u5fc5\u987b|\u9700\u8981|\u5bfc\u81f4|\u5bb9\u6613|\u65e0\u6cd5|\u4e0d\u652f\u6301|\u53cd\u590d)/i
const USER_ACTIVITY =
  /\b(?:review|read|check|verify|export|process|prepare|compare|reconcile|look up|sort|send|open|edit)\b.{0,85}\b(?:while|during|when)\b\s+\S|^during\b[^.?!]{4,80},\s+[^,.!?]{3,65}\b(?:set|check|review|prepare|process|export)\b/i
const ROLE_AT_WORK =
  /\b(?:coordinators?|supervisors?|operators?|analysts?|dispatchers?|cashiers?|reviewers?|agents?)\s+(?:set|check|review|prepare|process|export|sort)\b|(?:\u5ba2\u670d\u7763\u5bfc|\u503c\u73ed\u5458|\u63a5\u73ed\u4eba|\u8c03\u5ea6\u5458|\u5ba1\u6838\u5458).{0,16}(?:\u6bcf\u5929|\u6bcf\u6708|\u4ea4\u73ed|\u70b9\u51fb|\u9886\u53d6|\u5206\u62e3|\u5bfc\u51fa)/i
const CONCURRENT_ACTION =
  /\b(?:duplicate (?:claims?|submissions?)|simultaneous(?:ly)?|concurrent(?:ly)?|at the same time)\b|(?:\u91cd\u590d\u9886\u53d6|\u540c\u65f6\u9886\u53d6|\u7b2c\u4e8c\u4eba.{0,15}\u5df2\u9886\u53d6)/i
const NO_RELEVANT_EDGES =
  /\b(?:no (?:relevant |in-scope )?(?:exceptional cases|edge cases|failure cases)|(?:concurrent|duplicate) (?:claims?|submissions?) (?:cannot occur|are excluded))\b|\u6ca1\u6709(?:\u9002\u7528\u7684)?(?:\u5f02\u5e38\u573a\u666f|\u8fb9\u754c\u60c5\u51b5)|\u4e0d\u4f1a\u53d1\u751f(?:\u91cd\u590d\u9886\u53d6|\u5e76\u53d1\u63d0\u4ea4)/i
const EDGE_REACTION =
  /\b(?:shows?|displays?|rejects?|prevents?|cannot overwrite)\b|\u663e\u793a|\u63d0\u793a|\u770b\u5230|\u4e0d\u80fd\u8986\u76d6|\u62d2\u7edd/i

const DELIVERY_SCOPE =
  /(?:^|[.!?]\s+)(?:scope|in scope|out of scope)\s*:\s*\S|\b(?:this (?:release|iteration|change)|initial release|first release)\b.{0,65}\b(?:includes?|excludes?|covers?|limited to|only|does not include)\b|(?:\u672c\u671f|\u672c\u6b21|\u9996\u7248|\u7b2c\u4e00\u7248).{0,22}(?:\u8986\u76d6|\u5305\u542b|\u7eb3\u5165|\u4e0d\u542b|\u6392\u9664|\u4ec5\u9650|(?:\u4ec5|\u53ea)\u5305\u62ec)/i
const SCOPE_PENDING =
  /\b(?:scope.{0,14}(?:not (?:set|defined)|tbd|pending|unknown|undecided)|not (?:set|defined|agreed on) the scope|scope:\s*(?:tbd|none|unknown)|(?:has|have|had) yet to (?:decide|define|agree|determine|set))\b|\u8303\u56f4(?:\u5c1a)?(?:\u672a|\u6ca1\u6709)\u786e\u5b9a/i

export function reportsCurrentFriction(text: string): boolean {
  return CURRENT_FRICTION.test(text)
}

export function requestsFeatureChange(text: string): boolean {
  return CAPABILITY_REQUEST.test(text)
}

export function statesFeatureOutcome(text: string): boolean {
  return requestsFeatureChange(text) && REQUESTED_RESULT.test(text)
}

export function isFeatureProposal(text: string): boolean {
  return FEATURE_PROPOSAL.test(text)
}

const sentenceSegments = new Intl.Segmenter(['en', 'zh'], { granularity: 'sentence' })

export function quotesFeatureProposal(quote: string, document: string): boolean {
  return (
    isFeatureProposal(quote) ||
    [...sentenceSegments.segment(document)].some(
      ({ segment }) => segment.includes(quote) && isFeatureProposal(segment.trim())
    )
  )
}

export function statesFeatureScenario(text: string): boolean {
  return !FEATURE_PROPOSAL.test(text) && USER_ACTIVITY.test(text)
}

export function statesDeliveryScope(text: string): boolean {
  return DELIVERY_SCOPE.test(text) && !SCOPE_PENDING.test(text)
}

export function identifiesFeatureActor(text: string): boolean {
  return ROLE_AT_WORK.test(text)
}

export function explicitFeatureEdgeCondition(text: string): boolean | undefined {
  if (NO_RELEVANT_EDGES.test(text)) {
    return false
  }
  return CONCURRENT_ACTION.test(text) ? true : undefined
}

export function statesEdgeBehavior(text: string): boolean {
  return CONCURRENT_ACTION.test(text) && EDGE_REACTION.test(text)
}

export function supportsEdgeBehavior(text: string): boolean {
  return !CONCURRENT_ACTION.test(text) || statesEdgeBehavior(text)
}
