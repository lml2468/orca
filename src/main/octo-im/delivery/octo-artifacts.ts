import { lstat, open, realpath } from 'node:fs/promises'
import { extname, join } from 'node:path'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { visitParents } from 'unist-util-visit-parents'

const MAX_ARTIFACT_BYTES = 8 * 1024 * 1024
const MAX_ARTIFACTS = 4
const TYPES: Readonly<Record<string, string>> = {
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json'
}
const markdown = unified().use(remarkParse)

export function octoArtifactDirectory(deliveryId: string): string {
  return `octo-artifacts/${deliveryId}`
}

/** Only explicit artifact links produced for this delivery become Octo attachments. */
export function octoReplyArtifacts(text: string, deliveryId: string) {
  const prefix = `${octoArtifactDirectory(deliveryId)}/`
  const files = new Set<string>()
  const links: { start: number; end: number; name: string }[] = []
  visitParents(markdown.parse(text), 'link', (node) => {
    const url = node.url.replace(/^\.\//, '')
    if (!url.startsWith(prefix)) {
      return
    }
    const name = url.slice(prefix.length)
    if (!/^[a-z\d][a-z\d._-]{0,119}$/i.test(name)) {
      return
    }
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    if (start === undefined || end === undefined) {
      return
    }
    links.push({ start, end, name })
    if (TYPES[extname(name).toLowerCase()] && files.size < MAX_ARTIFACTS) {
      files.add(name)
    }
  })
  let prose = text
  for (const { start, end, name } of links.toReversed()) {
    prose = prose.slice(0, start) + name + prose.slice(end)
  }
  return { prose, files: [...files] }
}

export async function readOctoArtifact(
  workspace: string,
  deliveryId: string,
  name: string
): Promise<{ bytes: Buffer; name: string; mime: string }> {
  const root = await realpath(workspace)
  const target = join(root, 'octo-artifacts', deliveryId, name)
  const info = await lstat(target)
  const mime = TYPES[extname(name).toLowerCase()]
  if (!mime || !info.isFile() || info.nlink !== 1 || (await realpath(target)) !== target) {
    throw new Error('The Octo artifact is outside its reply directory.')
  }
  const file = await open(target, 'r')
  try {
    const stat = await file.stat()
    if (
      !stat.isFile() ||
      stat.ino !== info.ino ||
      stat.dev !== info.dev ||
      stat.size > MAX_ARTIFACT_BYTES
    ) {
      throw new Error('The Octo artifact changed or exceeds its size limit.')
    }
    const bytes = Buffer.alloc(stat.size + 1)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    if (bytesRead !== stat.size) {
      throw new Error('The Octo artifact changed during preparation.')
    }
    return { bytes: bytes.subarray(0, bytesRead), name, mime }
  } finally {
    await file.close()
  }
}
