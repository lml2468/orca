// Derived from Octo Channel Gateway 7aff1de, Apache-2.0. See resources/licenses/octo-channel-gateway.
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  type KeyObject
} from 'node:crypto'

const md5 = (value: string): string => createHash('md5').update(value).digest('hex')

function isPayload(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function wukongSessionKey(privateKey: KeyObject, remoteKey: string, salt: string): Buffer {
  const raw = Buffer.from(remoteKey, 'base64')
  if (raw.length !== 32 || Buffer.byteLength(salt) < 16) {
    throw new Error('IM_KEY_INVALID')
  }
  const publicKey = createPublicKey({
    format: 'der',
    type: 'spki',
    key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), raw])
  })
  const secret = diffieHellman({ privateKey, publicKey }).toString('base64')
  return Buffer.from(md5(secret).slice(0, 16))
}

export function decodeWukongPayload(
  encrypted: string,
  header: string,
  signature: string,
  key: Buffer,
  iv: Buffer
): Record<string, unknown> {
  const cipher = createCipheriv('aes-128-cbc', key, iv)
  const signed = Buffer.concat([cipher.update(header + encrypted, 'utf8'), cipher.final()])
  if (md5(signed.toString('base64')) !== signature) {
    throw new Error('IM_MESSAGE_KEY_INVALID')
  }
  const decipher = createDecipheriv('aes-128-cbc', key, iv)
  const plain = Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64')), decipher.final()])
  const payload: unknown = JSON.parse(plain.toString())
  if (!isPayload(payload)) {
    throw new Error('IM_PAYLOAD_INVALID')
  }
  return payload
}
