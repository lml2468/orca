import type { GitLabTriageDatabase } from './gitlab-triage-database'

export const GITLAB_TRIAGE_OPS = [
  'bind',
  'pause',
  'binding',
  'bindings',
  'enqueue',
  'inbox',
  'nextWork',
  'completeWork',
  'results',
  'nextAction',
  'beginAction',
  'settleAction',
  'actions'
] as const satisfies readonly (keyof GitLabTriageDatabase)[]

type GitLabTriageOp = (typeof GITLAB_TRIAGE_OPS)[number]
export type GitLabTriageInbox = {
  [K in GitLabTriageOp]: GitLabTriageDatabase[K] extends (...args: infer A) => infer R
    ? (...args: A) => Promise<R>
    : never
}

export function isGitLabTriageOp(op: string): op is GitLabTriageOp {
  return GITLAB_TRIAGE_OPS.some((entry) => entry === op)
}

export function callGitLabTriageOp(
  store: GitLabTriageDatabase,
  op: GitLabTriageOp,
  args: readonly unknown[]
): unknown {
  const method: (...args: never[]) => unknown = store[op]
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: args come from the matching typed GitLabTriageInbox operation.
  return method.apply(store, args as never[])
}
