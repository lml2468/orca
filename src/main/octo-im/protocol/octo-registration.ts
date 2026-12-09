// Derived from Octo Channel Gateway 7aff1de, Apache-2.0. See resources/licenses/octo-channel-gateway.
import { connectionFetch, connectionJson, httpConnectionFailure } from './octo-connection-error'

export type BotRegistration = {
  robot_id: string
  im_token: string
  ws_url: string
}

export async function registerBot(
  apiUrl: string,
  token: string,
  signal?: AbortSignal
): Promise<BotRegistration> {
  const response = await connectionFetch(
    `${apiUrl.replace(/\/+$/, '')}/v1/bot/register`,
    {
      method: 'POST',
      redirect: 'manual',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
        : AbortSignal.timeout(15_000),
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        agent_platform: 'orca',
        agent_hosting: 'self_hosted'
      })
    },
    'REGISTER'
  )
  if (!response.ok) {
    throw await httpConnectionFailure(response, 'REGISTER')
  }
  const data: unknown = await connectionJson(response, 'REGISTER', 'IM_REGISTRATION_INVALID')
  if (
    !data ||
    typeof data !== 'object' ||
    !('robot_id' in data) ||
    typeof data.robot_id !== 'string' ||
    !data.robot_id ||
    !('im_token' in data) ||
    typeof data.im_token !== 'string' ||
    !data.im_token ||
    !('ws_url' in data) ||
    typeof data.ws_url !== 'string' ||
    !data.ws_url
  ) {
    throw new Error('IM_REGISTRATION_INVALID')
  }
  const url = new URL(data.ws_url)
  if (!['wss:', 'ws:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('IM_WS_URL_INVALID')
  }
  if (url.protocol === 'ws:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('IM_WS_TLS_REQUIRED')
  }
  return { robot_id: data.robot_id, im_token: data.im_token, ws_url: data.ws_url }
}
