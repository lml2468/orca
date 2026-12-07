type Document = { source: string; text: string }
type DiagnosticField = 'correlationId' | 'diagnosticWindow'

const REQUEST_ID =
  /(?:\b(?:request|trace|correlation)[ -]?(?:id|identifier)\b|\u8bf7\u6c42\u53f7|\u8bf7\u6c42\s*ID|\u5173\u8054\s*ID)\s*(?:(?:\bis\b|\bwas\b|\u662f|\u4e3a|[:=\uff1a])\s*)?([\da-z][\da-z_-]{3,})\b/i
const UNRELATED_ID =
  /\b(?:unrelated|example|sample|dummy|placeholder)\b|\u65e0\u5173|\u793a\u4f8b|\u5360\u4f4d/i
const ABSENT_ID =
  /\b(?:no|without)\s+(?:a\s+)?(?:request|trace|correlation)[ -]?id\b|\b(?:not (?:available|provided|captured|known)|unknown|unavailable|missing|none)\b|\u672a(?:\u63d0\u4f9b|\u8bb0\u5f55|\u6355\u83b7)|\u672a\u77e5/i
const TIME = /\b\d{1,2}:\d{2}(?::\d{2})?\b/
const NAMED_ZONE = /\b(?:UTC|GMT)(?:\s*[+-]\d{1,2}(?::?\d{2})?)?\b/i
const TIMESTAMP_WITH_ZONE = /\b\d{1,2}:\d{2}(?::\d{2})?(?:Z\b|[+-]\d{2}:?\d{2}\b)/i
const DIAGNOSTIC =
  /\b(?:logs?|logged|trace|error code|recorded)\b|\u65e5\u5fd7|\u9519\u8bef\u7801|\u8bb0\u5f55\u5230/i

export function diagnosticAnchor(field: DiagnosticField, text: string): string | null {
  if (field === 'correlationId') {
    const id = REQUEST_ID.exec(text)?.[1]
    return id && /[\d_-]/.test(id) && !UNRELATED_ID.test(text) && !ABSENT_ID.test(text) ? id : null
  }
  const hasZonedTime =
    TIMESTAMP_WITH_ZONE.test(text) ||
    (NAMED_ZONE.test(text) && TIME.test(text.replace(NAMED_ZONE, '')))
  return hasZonedTime && DIAGNOSTIC.test(text) ? text : null
}

export function explicitDiagnosticEvidence(field: DiagnosticField, documents: Document[]) {
  const matches = new Map<string, { source: string; quote: string }>()
  const sentences = new Intl.Segmenter(['en', 'zh'], { granularity: 'sentence' })
  for (const { source, text } of documents) {
    // An explicit exclusion can follow the identifier in the same paragraph.
    for (const line of text.split('\n')) {
      if (field === 'correlationId' && (UNRELATED_ID.test(line) || ABSENT_ID.test(line))) {
        continue
      }
      if (field === 'diagnosticWindow' && line.trim().length <= 300) {
        const quote = line.trim()
        const anchor = diagnosticAnchor(field, quote)
        if (anchor) {
          matches.set(anchor, { source, quote })
          continue
        }
      }
      for (const { segment } of sentences.segment(line)) {
        const quote = segment.trim()
        const anchor = diagnosticAnchor(field, quote)
        if (anchor && quote.length <= 300) {
          matches.set(anchor, { source, quote })
        }
      }
    }
  }
  return matches.size === 1 ? matches.values().next().value : undefined
}

const OBSERVED_FAILURE =
  /\b(?:disappears?|disappeared|vanishes|vanished|crashes|crashed|hangs|hung|freezes|froze|fails|failed)\b|\b(?:shows?|returns?|returned) (?:an? error|(?:HTTP )?[45]\d\d)\b|\u6d88\u5931|\u5d29\u6e83|\u5361\u6b7b|\u62a5\u9519|\u5931\u8d25/i
const UNOBSERVED_FAILURE =
  /\b(?:if|should|may|might|would|could|expected|supposed|can|not|never)\b|\u5982\u679c|\u5e94\u8be5|\u9884\u671f|\u53ef\u80fd|\u6ca1\u6709|\u672a\u51fa\u73b0|[?\uff1f]/i

export function observedReproductionOutcome(document: string, steps: string): string | undefined {
  const start = document.indexOf(steps)
  if (start === -1) {
    return undefined
  }
  const segmenter = new Intl.Segmenter(['en', 'zh'], { granularity: 'sentence' })
  const lastStep = [...segmenter.segment(steps)].at(-1)?.segment.trim()
  const following = segmenter
    .segment(document.slice(start + steps.length).trim())
    [Symbol.iterator]()
  const nextSentence = following.next().value?.segment.trim()
  return [lastStep, nextSentence].find(
    (sentence) =>
      sentence &&
      sentence.length <= 300 &&
      OBSERVED_FAILURE.test(sentence) &&
      !UNOBSERVED_FAILURE.test(sentence)
  )
}

const UNISOLATED_TRIGGER =
  /\b(?:could not|cannot|can't|haven't|have not|unable to)\s+(?:reliably\s+)?(?:isolate|identify|reproduce)|\bno (?:reliable )?(?:reproduction|repro) steps\b|\u65e0\u6cd5\u590d\u73b0|\u6ca1\u6709\u590d\u73b0\u6b65\u9aa4/i
const REPRODUCTION_ACTION =
  /(?:^|[:\n;,.)]\s*|\b(?:first|then|next|after)\s+)(?:open|navigate|choose|select|switch|sign in|log in|click|tap|run|restart|upload|import|enable|disable|send|enter|press|install|execute|set)\b|\b(?:i|we|the user)\s+(?:opened|selected|clicked|tapped|signed in|logged in|ran|switched|uploaded|imported|entered|executed)\b|(?:\u6253\u5f00|\u70b9\u51fb|\u9009\u62e9|\u5207\u6362\u5230|\u767b\u5f55|\u8f93\u5165|\u4e0a\u4f20|\u5bfc\u5165|\u6309\u4e0b)/i

export function supportsReproductionSteps(quote: string, document: string): boolean {
  return REPRODUCTION_ACTION.test(quote) && !UNISOLATED_TRIGGER.test(document)
}

export function identifiesAffectedSurface(text: string): boolean {
  return (
    /(?:\u8be6\u60c5|\u660e\u7ec6|\u9875\u9762|\u5217\u8868|\u770b\u677f|\u9762\u677f|\u7a97\u53e3).{0,30}(?:\u9884\u89c8|\u5bfc\u51fa|\u5165\u53e3|\u6309\u94ae|\u52a0\u8f7d|\u70b9\u51fb)/i.test(
      text
    ) &&
    /(?:\u505c\u5728|\u5361\u5728|\u5931\u8d25|\u9519\u8bef|\u7a7a\u767d|\u6d88\u5931)/i.test(text)
  )
}
