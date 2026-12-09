import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { detectImageFileSignature } from '../../../shared/file-content/image-file-signature'
import { hostAddresses, systemAddressLookup } from '../../bots/tool-oauth/oauth-endpoint-address'
import { fetchWithPinnedAddresses } from '../../host/pinned-address-fetch'
import { isPublicIpAddress } from '../../network/public-ip-address'
import { getAgentSessionAttachmentStore } from '../../native-chat/agent-session-attachments/agent-session-attachment-store-registry'

const MAX_IMAGE_BYTES = 2 * 1024 * 1024
const MAX_JSON_BYTES = 64 * 1024
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]']
const OCTO_FILE_PATH = /^\/(?:v1\/)?(?:bot\/)?file\//
const PRESIGN_QUERY =
  /^(?:x-amz-|x-goog-|q-sign-|signature$|sig$|expires$|expiry$|expire$|token$|access_token$|ossaccesskeyid$)/i

const presignResponse = lazyZodSchema(() =>
  z.object({
    method: z.literal('PUT'),
    uploadUrl: z.string().max(16384),
    downloadUrl: z.string().max(8192),
    contentType: z
      .string()
      .max(8192)
      .regex(/^[^\r\n]+$/)
      .optional(),
    contentDisposition: z
      .string()
      .max(8192)
      .regex(/^[^\r\n]+$/)
      .optional(),
    maxFileSize: z.number().int().optional(),
    expiredTime: z.number().optional()
  })
)

export async function readOctoBody(response: Response, limit: number): Promise<Buffer> {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    throw new Error('Octo response is too large.')
  }
  const reader = response.body?.getReader()
  if (!reader) {
    return Buffer.alloc(0)
  }
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const result = await reader.read()
      if (result.done) {
        return Buffer.concat(chunks, size)
      }
      size += result.value.byteLength
      if (size > limit) {
        await reader.cancel()
        throw new Error('Octo response is too large.')
      }
      chunks.push(result.value)
    }
  } finally {
    reader.releaseLock()
  }
}

function permittedUrl(url: URL, api: URL): boolean {
  return (
    !url.username &&
    !url.password &&
    !url.hash &&
    (url.protocol === 'https:' ||
      (url.protocol === 'http:' && url.origin === api.origin && LOOPBACK.includes(url.hostname)))
  )
}

async function downloadImage(api: URL, token: string, source: string, signal: AbortSignal) {
  const path = source.replace(/^file\/(?:preview\/)?/, '')
  const basePath = api.pathname.replace(/\/$/, '')
  let url = /^(?:[a-z][a-z\d+.-]*:|\/)/i.test(source)
    ? new URL(source, api)
    : new URL(`${basePath}/file/${path}`, api)
  for (let hop = 0; hop <= 3; hop++) {
    signal.throwIfAborted()
    if (!permittedUrl(url, api)) {
      return
    }
    let response: Response
    if (url.origin === api.origin) {
      const filePath = url.pathname.startsWith(`${basePath}/`)
        ? url.pathname.slice(basePath.length)
        : url.pathname
      if (!OCTO_FILE_PATH.test(filePath)) {
        return
      }
      response = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal,
        redirect: 'manual'
      })
    } else {
      const addresses = await hostAddresses(url, systemAddressLookup)
      if (!addresses.length || !addresses.every(isPublicIpAddress)) {
        return
      }
      response = await fetchWithPinnedAddresses(
        url.href,
        { signal },
        addresses.map((address) => ({ address }))
      )
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      await response.body?.cancel()
      if (!location) {
        return
      }
      url = new URL(location, url)
      continue
    }
    if (!response.ok) {
      await response.body?.cancel()
      return
    }
    return readOctoBody(response, MAX_IMAGE_BYTES)
  }
  return undefined
}

export async function storeOctoImages(
  apiUrl: string,
  token: string,
  sources: readonly string[],
  signal: AbortSignal
): Promise<string[]> {
  const store = getAgentSessionAttachmentStore()
  if (!store) {
    return []
  }
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
  const paths: string[] = []
  for (const [index, source] of sources.slice(0, 4).entries()) {
    if (bounded.aborted) {
      break
    }
    try {
      const bytes = await downloadImage(new URL(apiUrl), token, source, bounded)
      const signature = bytes && detectImageFileSignature(bytes)
      if (bytes && signature && !bounded.aborted) {
        paths.push(await store.storeFile(`octo-image-${index + 1}.${signature.extension}`, bytes))
      }
    } catch {
      // A missing image does not discard the rest of the request.
    }
  }
  return paths
}

export async function uploadOctoAttachment(
  apiUrl: string,
  token: string,
  file: { bytes: Buffer; name: string; mime: string },
  signal: AbortSignal
): Promise<string> {
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
  const params = new URLSearchParams({ filename: file.name, fileSize: String(file.bytes.length) })
  const response = await fetch(`${apiUrl}/v1/bot/upload/presigned?${params}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: bounded,
    redirect: 'error'
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error('Octo refused the attachment upload.')
  }
  const body = await readOctoBody(response, MAX_JSON_BYTES)
  const result = presignResponse.parse(JSON.parse(body.toString('utf8')))
  const api = new URL(apiUrl)
  const upload = new URL(result.uploadUrl)
  const download = new URL(result.downloadUrl, `${apiUrl}/`)
  if (
    !permittedUrl(upload, api) ||
    !permittedUrl(download, api) ||
    (result.maxFileSize !== undefined && result.maxFileSize !== file.bytes.length) ||
    (result.expiredTime !== undefined && result.expiredTime * 1000 <= Date.now()) ||
    [...download.searchParams.keys()].some((key) => PRESIGN_QUERY.test(key)) ||
    /\/(?:v1\/)?(?:bot\/)?file\/(?:preview|download|upload)(?:\/|$)/i.test(download.pathname)
  ) {
    throw new Error('Octo returned invalid attachment URLs.')
  }
  const stored = await fetch(upload, {
    method: 'PUT',
    headers: {
      'Content-Type': result.contentType ?? file.mime,
      ...(result.contentDisposition ? { 'Content-Disposition': result.contentDisposition } : {})
    },
    body: new Uint8Array(file.bytes),
    signal: bounded,
    redirect: 'error'
  })
  await stored.body?.cancel()
  if (!stored.ok) {
    throw new Error('Octo could not store the attachment.')
  }
  return download.href
}
