const EXECUTED_CHECK =
  /\b(?:i|we|qa|the (?:tester|team))\s+(?:(?:have|has|already)\s+)*(?:ran|executed|tested|retested|verified|measured|observed|checked)\b|\b(?:acceptance|verification|validation)?\s*(?:tests?|checks?|verification|validation)\s+(?:(?:was|were|has been|have been)\s+)?(?:executed|performed|completed|passed|failed)\b|\b(?:actual|observed) results?\b|\u5df2(?:\u7ecf)?(?:\u6267\u884c|\u5b8c\u6210|\u8fdb\u884c)(?:\u4e86)?(?:\u9a8c\u6536|\u6d4b\u8bd5|\u9a8c\u8bc1|\u590d\u6d4b)|(?:\u5b9e\u6d4b|\u590d\u6d4b|\u9a8c\u6536\u7ed3\u679c|\u5b9e\u9645\u89c2\u5bdf|\u5b9e\u9645\u7ed3\u679c)(?:[\s:\uff1a]|\u901a\u8fc7|\u5931\u8d25|\u770b\u5230|\u8fd4\u56de|\u5f97\u5230|\u663e\u793a|\u6570\u636e)/i
const CRITERION_SETUP =
  /\b(?:given|when|if|with|after|once|acceptance criteria)\b|\u9a8c\u6536(?:\u6761\u4ef6|\u6807\u51c6)?\s*[:\uff1a]|\u5f53.{1,60}\u65f6|\u5982\u679c/i
const EXPECTED_OUTCOME =
  /\b(?:then|must|should|expected|exactly|only)\b|\u6070\u597d|\u53ea(?:\u6709|\u51fa\u73b0|\u663e\u793a|\u8fd4\u56de|\u5305\u542b)|\u5e94(?:\u8be5|\u663e\u793a|\u8fd4\u56de|\u5305\u542b)|\u4e0d\u5f97|\u9884\u671f/i

export function specifiesAcceptanceCriteria(text: string): boolean {
  return CRITERION_SETUP.test(text) && EXPECTED_OUTCOME.test(text) && !EXECUTED_CHECK.test(text)
}

export function reportsExecutedAcceptance(text: string): boolean {
  return EXECUTED_CHECK.test(text)
}
