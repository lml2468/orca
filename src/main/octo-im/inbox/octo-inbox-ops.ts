// Async worker RPC table mirroring OctoInboxStore methods across the bots-db-worker boundary.
import type { OctoInboxStore } from './octo-inbox-store'
export type {
  OctoBinding,
  OctoCardBinding,
  OctoCardBindingKind,
  OctoInboxEntry
} from './octo-inbox-store'

export const OCTO_INBOX_OPS = [
  'bindings',
  'save',
  'remove',
  'take',
  'replySource',
  'ignoreEvent',
  'next',
  'settle',
  'beginReply',
  'recordReply',
  'replyReceipt',
  'saveCardBinding',
  'updateCardBindingSeq',
  'getCardBinding',
  'findCardBindingsByTarget',
  'listCardBindingsForConversation',
  'deleteCardBinding',
  'uncertain',
  'prune'
] as const satisfies readonly (keyof OctoInboxStore)[]

type OctoInboxOp = (typeof OCTO_INBOX_OPS)[number]
export type OctoInbox = {
  [K in OctoInboxOp]: OctoInboxStore[K] extends (...args: infer A) => infer R
    ? (...args: A) => Promise<R>
    : never
}

export function isOctoInboxOp(op: string): op is OctoInboxOp {
  return OCTO_INBOX_OPS.some((entry) => entry === op)
}

export function callOctoInboxOp(
  store: OctoInboxStore,
  op: OctoInboxOp,
  args: readonly unknown[]
): unknown {
  const method: (...args: never[]) => unknown = store[op]
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the args crossed the worker boundary from an OctoInbox call of this same op.
  return method.apply(store, args as never[])
}
