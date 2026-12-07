import type { GitLabTriageBotStore } from './gitlab-triage-bot-store'

export const GITLAB_TRIAGE_BOT_OPS = [
  'cursor',
  'checkpoint',
  'markFeedCheckpoint',
  'snapshot',
  'accept',
  'nextDelivery',
  'failDelivery',
  'complete',
  'nextNotification',
  'finishNotification',
  'deliveryStatus',
  'retryDelivery',
  'confirmStage',
  'results'
] as const satisfies readonly (keyof GitLabTriageBotStore)[]

type Operation = (typeof GITLAB_TRIAGE_BOT_OPS)[number]
export type GitLabTriageBotRemote = {
  [K in Operation]: GitLabTriageBotStore[K] extends (...args: infer A) => infer R
    ? (...args: A) => Promise<R>
    : never
}

export function isGitLabTriageBotOp(op: string): op is Operation {
  return GITLAB_TRIAGE_BOT_OPS.some((entry) => entry === op)
}

export function callGitLabTriageBotOp(
  store: GitLabTriageBotStore,
  op: Operation,
  args: readonly unknown[]
): unknown {
  const method: (...args: never[]) => unknown = store[op]
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the Bot DB client forwards the typed arguments for this operation.
  return method.apply(store, args as never[])
}
