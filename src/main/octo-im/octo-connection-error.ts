// Derived from Octo Channel Gateway 7aff1de, Apache-2.0. See resources/licenses/octo-channel-gateway.
import { parseRetryAfterMs } from './octo-retry-after'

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

export function connectionFailure(error: unknown): ImConnectionError {
  if (error instanceof ImConnectionError) {
    return error
  }
  const code =
    error instanceof Error && /^IM_[A-Z0-9_]+$/.test(error.message)
      ? error.message
      : 'IM_CONNECTION_FAILED'
  const terminal = [
    'IM_CREDENTIALS_REQUIRED',
    'IM_BOT_TOKEN_INVALID',
    'IM_BOT_IDENTITY_MISMATCH',
    'IM_TENANT_NOT_ACTIVE',
    'IM_AUTH_IDENTITY_INVALID',
    'IM_REGISTRATION_INVALID',
    'IM_WS_URL_INVALID',
    'IM_WS_TLS_REQUIRED',
    'IM_ALREADY_CONNECTED',
    'IM_DISPOSE_FAILED',
    'IM_TRANSPORT_DISPOSE_FAILED',
    'IM_FIELD_TOO_LARGE',
    'IM_FRAME_TRUNCATED',
    'IM_BINARY_REQUIRED',
    'IM_FRAME_TOO_LARGE',
    'IM_LENGTH_INVALID',
    'IM_KEY_INVALID',
    'IM_HANDSHAKE_REQUIRED',
    'IM_PROTOCOL_ERROR',
    'IM_MESSAGE_KEY_INVALID',
    'IM_PAYLOAD_INVALID'
  ].includes(code)
  return new ImConnectionError(code, !terminal)
}

export async function connectionFetch(
  url: string,
  init: RequestInit,
  phase: 'AUTH' | 'REGISTER'
): Promise<Response> {
  try {
    return await fetch(url, init)
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new ImConnectionError(`IM_${phase}_TIMEOUT`, true)
    }
    if (init.signal?.aborted) {
      throw error
    }
    throw new ImConnectionError(`IM_${phase}_NETWORK_ERROR`, true)
  }
}

export async function httpConnectionFailure(
  response: Response,
  phase: 'AUTH' | 'REGISTER'
): Promise<ImConnectionError> {
  const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after')) ?? 0
  await response.body?.cancel()
  const terminal =
    response.status < 400 ||
    [
      400, 401, 403, 404, 405, 407, 410, 411, 413, 414, 415, 416, 417, 422, 426, 428, 431, 451
    ].includes(response.status)
  return new ImConnectionError(
    `IM_${phase}_HTTP_${response.status}`,
    !terminal,
    Number.isFinite(retryAfterMs) ? retryAfterMs : 0
  )
}

export async function connectionJson(
  response: Response,
  phase: 'AUTH' | 'REGISTER',
  invalidCode: string
): Promise<unknown> {
  try {
    return await response.json()
  } catch (error) {
    if (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name)) {
      throw new ImConnectionError(`IM_${phase}_TIMEOUT`, true)
    }
    if (error instanceof TypeError) {
      throw new ImConnectionError(`IM_${phase}_NETWORK_ERROR`, true)
    }
    throw new ImConnectionError(invalidCode, false)
  }
}
