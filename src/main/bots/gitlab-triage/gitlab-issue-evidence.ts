import type { GitLabFeedEvidence } from '../../gitlab/triage/gitlab-project-contract'
import type { GitLabTriagePolicy } from '../../gitlab/triage/gitlab-triage-decision'

type Evidence = Extract<GitLabFeedEvidence, { context: object }>
export type GitLabIssueStageInput = Evidence & {
  context: Evidence['context'] & { policy: GitLabTriagePolicy }
}

const UNREADABLE_ATTACHMENT =
  /!\[[^\]]*\]\([^\r\n)]*\)|\[[^\]]*\]\([^\r\n)]*\/uploads\/[^\r\n)]*\)/i

export function evidenceText(body: string): string {
  return body
    .replace(/<!--[^]*?(?:-->|$)/g, '')
    .replace(new RegExp(UNREADABLE_ATTACHMENT, 'gi'), '')
    .split('\n')
    .filter(
      (line) =>
        !/^\s*#{1,6}\s/.test(line) &&
        !/^\s*(?:[-*>]\s*)?(?:\u5f85\u8865\u5145|\u5f85\u586b\u5199|\u5f85\u786e\u8ba4|tbd|todo|n\/a|not applicable|\[\s*\]|\u2026|\.\.\.)[\u3002.!]?\s*$/i.test(
          line
        )
    )
    .join('\n')
    .trim()
}

export function modelEvidence(input: GitLabIssueStageInput) {
  const { issue, notes } = input.context
  const documents = [
    { source: 'title', text: issue.title.trim() },
    { source: 'description', text: evidenceText(issue.description) },
    ...notes.map((note) => ({ source: `note:${note.id}`, text: evidenceText(note.body) }))
  ]
  const coverage = {
    ...input.coverage,
    inaccessibleAttachments: [issue.description, ...notes.map(({ body }) => body)].some((body) =>
      UNREADABLE_ATTACHMENT.test(body.replace(/<!--[^]*?(?:-->|$)/g, ''))
    )
  }
  return { documents, coverage }
}

export function locateEvidenceQuote(
  quote: string,
  selected: { source: string; quote: string },
  documents: ReturnType<typeof modelEvidence>['documents']
) {
  const exact = quote.trim()
  if (exact.length < 2 || !/[\p{L}\p{N}]/u.test(exact)) {
    return null
  }
  if (selected.quote.includes(exact)) {
    return { source: selected.source, quote: exact }
  }
  // The verbatim text can repair a wrong excerpt number only when it identifies one source.
  const matches = documents.filter(({ text }) => text.includes(exact))
  return matches.length === 1 ? { source: matches[0].source, quote: exact } : null
}

export type IssueExcerpt = { id: number; source: string; text: string }
const MAX_QUOTE_LENGTH = 300

export function evidenceExcerpts(documents: ReturnType<typeof modelEvidence>['documents']) {
  const segmenter = new Intl.Segmenter(['en', 'zh'], { granularity: 'sentence' })
  const excerpts: IssueExcerpt[] = []
  for (const { source, text } of documents) {
    const texts = new Set<string>()
    for (const line of text.split('\n')) {
      if (line.length <= MAX_QUOTE_LENGTH) {
        texts.add(line.trim())
      }
      for (const { segment } of segmenter.segment(line)) {
        for (let offset = 0; offset < segment.length; offset += MAX_QUOTE_LENGTH) {
          texts.add(segment.slice(offset, offset + MAX_QUOTE_LENGTH).trim())
        }
      }
    }
    for (const excerpt of texts) {
      if (excerpt.length >= 2 && /[\p{L}\p{N}]/u.test(excerpt)) {
        excerpts.push({ id: excerpts.length + 1, source, text: excerpt })
      }
    }
  }
  return excerpts
}
