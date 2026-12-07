import { randomUUID } from 'node:crypto'

export type GitLabIssueInference = (
  prompt: {
    format: object
    messages: { role: 'system' | 'user'; content: string }[]
    maxTokens: number
  },
  signal: AbortSignal
) => Promise<unknown>

const SESSION_PREFIX = 'gitlab-triage-'

export function gitLabTriageSessionId(): string {
  return `${SESSION_PREFIX}${randomUUID()}`
}

export function isGitLabTriageSession(sessionId: string): boolean {
  return sessionId.startsWith(SESSION_PREFIX)
}
