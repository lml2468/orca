const CONTEXT =
  /\b(?:versions?|roles?|clients?|deployments?|editions?|permissions?)\b|(?:\u7248\u672c|\u89d2\u8272|\u5ba2\u6237\u7aef|\u5b89\u88c5\u7c7b\u578b|\u90e8\u7f72|\u6743\u9650)/i
const CONTEXT_INVARIANT_RULE =
  /\b(?:same|identical|uniform) (?:definition|meaning|rule|behavior|behaviour)\b.{0,30}\b(?:all|every|regardless)\b|\b(?:all|every)\b.{0,50}\b(?:same|identical|uniform) (?:definition|meaning|rule|behavior|behaviour)\b|\u6240\u6709.{1,45}(?:\u4f7f\u7528|\u91c7\u7528|\u9075\u5faa)(?:\u540c\u4e00(?:\u4e2a|\u9879|\u5957)?|\u76f8\u540c\u7684?|\u7edf\u4e00\u7684?)(?:\u5b9a\u4e49|\u89c4\u5219|\u884c\u4e3a|\u6362\u7b97)/i
const UNIVERSAL_CONTEXT =
  /\b(?:for|on|across|in) (?:all|every)\b.{0,32}\b(?:versions?|roles?|clients?|deployments?|editions?)\b|\ball (?:supported )?(?:installs?|installations?|deployments?)\b/i
const CONTEXT_DEPENDENCY =
  /\b(?:depends? on|varies? (?:by|with|across)|differs? (?:by|with|across))\b.{0,24}\b(?:versions?|roles?|clients?|deployments?|editions?|permissions?)\b|(?:\u6309|\u53d6\u51b3\u4e8e|\u4f9d\u8d56|\u56e0).{0,22}(?:\u7248\u672c|\u89d2\u8272|\u5ba2\u6237\u7aef|\u5b89\u88c5\u7c7b\u578b|\u90e8\u7f72|\u6743\u9650).{0,12}(?:\u533a\u5206|\u4e0d\u540c|\u800c\u5f02|\u53d8\u5316)/i
const QUALIFIED =
  /\b(?:not all|not the same|except(?: for)?|may vary)\b|\u5e76\u975e|\u4e0d\u662f\u6240\u6709|\u4e0d\u540c\u5b9a\u4e49|\u9664\u5916|\u4f8b\u5916|[?\uff1f]/i
const GUIDE_SECTION =
  /\u300a[^\u300b\r\n]{2,80}\u300b\s*(?:\u7b2c\s*\d+(?:\.\d+)*\s*[\u8282\u7ae0]|\u00a7\s*\d+)|\b(?:official|published|product)\b.{0,80}\b(?:guide|manual|documentation|glossary)\b.{0,25}\b(?:chapter|section)\s+\d/i
const RULE_REFERENCE =
  /\b(?:table|rule|definition|defines|matrix|documented)\b|\u8868|\u89c4\u5219|\u5b9a\u4e49/i
const UNRELIABLE_REFERENCE =
  /\b(?:unrelated|unofficial|speculation|forum)\b|\u65e0\u5173|\u975e\u5b98\u65b9|\u63a8\u6d4b/i
const EXPLICIT_QUESTION =
  /\b(?:i|we) (?:want|need|would like) to (?:know|confirm|find out) (?:whether|if|how|what|which|when)\b|(?:\u60f3|\u9700\u8981|\u60f3\u8981)\u786e\u8ba4.{1,90}(?:\u662f\u5426|\u80fd\u4e0d\u80fd|\u53ef\u4e0d\u53ef\u4ee5|\u662f.{1,30}\u8fd8\u662f)/i

export function explicitContextRequirement(text: string): boolean | undefined {
  if (CONTEXT_DEPENDENCY.test(text)) {
    return true
  }
  if (
    !QUALIFIED.test(text) &&
    ((CONTEXT.test(text) && CONTEXT_INVARIANT_RULE.test(text)) ||
      (UNIVERSAL_CONTEXT.test(text) && /\b(?:same|defines?|applies)\b/i.test(text)))
  ) {
    return false
  }
  return undefined
}

export function identifiesRuleSource(text: string): boolean {
  return GUIDE_SECTION.test(text) && RULE_REFERENCE.test(text) && !UNRELIABLE_REFERENCE.test(text)
}

export function statesQuestion(text: string): boolean {
  return EXPLICIT_QUESTION.test(text)
}

const QUESTION_WORKFLOW =
  /\b(?:while|when)\s+(?:(?:i|we|they)\s+)?(?:review(?:ing)?|compar(?:e|ing)|reconcil(?:e|ing)|audit(?:ing)?|prepar(?:e|ing)|process(?:ing)?|migrat(?:e|ing)|read(?:ing)?|export(?:ing)?)\s+(?:(?:a|an|the|our)\s+)?[a-z0-9][\w-]+\b|\u5728[^\u3002\uff1f\uff01\uff0c]{0,24}(?:\u6838\u5bf9|\u67e5\u770b|\u6bd4\u8f83|\u5bf9\u8d26|\u5ba1\u6838|\u5904\u7406|\u5bfc\u51fa)[^\u3002\uff1f\uff01\uff0c]{2,40}(?:\u65f6|\u671f\u95f4|\u8fc7\u7a0b\u4e2d)/i

export function statesQuestionUseCase(text: string): boolean {
  return QUESTION_WORKFLOW.test(text)
}

const ANSWER_STATEMENT =
  /\b\d+(?:[.,]\d+)?\s*[\w%]+\s*=\s*\d|\b(?:can(?:not)?|can't|must|is allowed to|is permitted to)\s+(?:open|view|read|change|edit|modify|use|access|convert|export|delete|create|configure|run|be opened|be changed)\b|\bdefines?\s+[\w+-]+(?:\s+[\w+-]+){0,3}\s+as\s+(?!whether\b)\S|\b(?:opens? directly|requires? conversion|(?:is|are) (?:not )?(?:supported|allowed|permitted))\b|(?:\u53ea\u80fd\u67e5\u770b|\u4e0d\u80fd\u6267\u884c\u6062\u590d)|(?:\u53ef\u4ee5|\u4e0d\u80fd|\u4e0d\u5141\u8bb8|\u5141\u8bb8|\u5fc5\u987b|\u652f\u6301|\u4e0d\u652f\u6301)(?:\u6253\u5f00|\u67e5\u770b|\u4fee\u6539|\u7f16\u8f91|\u8f6c\u6362|\u8bbf\u95ee|\u4f7f\u7528|\u5bfc\u51fa|\u8bbe\u7f6e)/i
const UNANSWERED =
  /\b(?:whether|wonder(?:ing)?|speculat\w*|maybe|not sure|unknown|want to know|need to confirm)\b|\u662f\u5426|\u60f3\u786e\u8ba4|\u9700\u8981\u786e\u8ba4|\u95ee\u7684\u662f|\u80fd\u4e0d\u80fd|\u53ef\u4e0d\u53ef\u4ee5|\u63a8\u6d4b|[?\uff1f]/i

export function statesAnswer(text: string): boolean {
  const sentences = new Intl.Segmenter(['en', 'zh'], { granularity: 'sentence' })
  return [...sentences.segment(text)].some(
    ({ segment }) => ANSWER_STATEMENT.test(segment) && !UNANSWERED.test(segment)
  )
}
