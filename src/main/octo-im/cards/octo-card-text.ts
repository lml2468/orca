// Separates plain-text rune clamping from leaf Adaptive Card TextBlock Markdown escaping to prevent double-escaping.

export function clampCardRunes(value: string, maxRunes: number): string {
  if (maxRunes <= 0) {
    return ''
  }
  const runes = Array.from(value)
  if (runes.length <= maxRunes) {
    return value
  }
  if (maxRunes === 1) {
    return '…'
  }
  return `${runes.slice(0, maxRunes - 1).join('')}…`
}

export function normalizeOctoPlainCardField(
  raw: string,
  maxRunes: number,
  options?: { preserveNewlines?: boolean; fallback?: string }
): string {
  const fallback = options?.fallback ?? '—'
  const normalized = options?.preserveNewlines
    ? raw
        .replace(/\r\n?/g, '\n')
        .replace(/[^\S\n]+/g, ' ')
        .trim()
    : raw.replace(/\s+/g, ' ').trim()
  return clampCardRunes(normalized || fallback, maxRunes)
}

/** Escapes Markdown link/tag metacharacters at leaf TextBlock.text creation so octo-server's goldmark URL allowlist never rejects untrusted text. */
export function escapeOctoMarkdownTextBlock(
  raw: string,
  maxRunes: number,
  options?: { preserveNewlines?: boolean; fallback?: string }
): string {
  const fallback = options?.fallback ?? '—'
  const normalized = options?.preserveNewlines
    ? raw
        .replace(/\r\n?/g, '\n')
        .replace(/[^\S\n]+/g, ' ')
        .trim()
    : raw.replace(/\s+/g, ' ').trim()
  if (!normalized) {
    return clampCardRunes(fallback, maxRunes)
  }
  const escaped = normalized
    .replace(/[\\`*[\]<>]/g, '\\$&')
    .replace(/(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, '\\$&')
  return clampCardRunes(escaped, maxRunes)
}

export function formatOctoCardDuration(ms: number): string {
  const safe = Math.max(0, Math.floor(ms))
  if (safe < 1_000) {
    return `${safe}ms`
  }
  if (safe < 60_000) {
    return `${(safe / 1_000).toFixed(1).replace(/\.0$/, '')}s`
  }
  const minutes = Math.floor(safe / 60_000)
  const seconds = Math.floor((safe % 60_000) / 1_000)
  return `${minutes}m ${seconds}s`
}
