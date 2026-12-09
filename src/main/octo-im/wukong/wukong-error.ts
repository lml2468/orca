// Derived from Octo Channel Gateway 7aff1de, Apache-2.0. See resources/licenses/octo-channel-gateway.

export class ImConnectionError extends Error {
  constructor(
    code: string,
    readonly retryable: boolean,
    readonly retryAfterMs = 0
  ) {
    super(code)
  }
}

export function wukongConnectionFailure(
  phase: 'CONNECT_REJECTED' | 'SERVER_DISCONNECTED',
  reason: number
): ImConnectionError {
  const terminal = [2, 4, 8, 9, 11, 13, 19, 20, 21, 23, 27].includes(reason)
  return new ImConnectionError(`IM_${phase}_${reason}`, !terminal)
}
