/** A pdf.js text item, as the page text needs it. */
export interface PdfTextItem {
  str: string
  /** pdf.js's transform: [a, b, c, d, x, y], with y measured up from the page's bottom. */
  transform: number[]
  width: number
  height: number
}

/** Text items further apart than this many line heights read as separate visuals. */
const COLUMN_GAP = 4
/** Icon glyphs in the Private Use Area don't represent readable text. */
const ICON_GLYPHS = /[\uE000-\uF8FF]/g

/**
 * A page's text as lines, top to bottom and left to right. Words on one line are
 * joined with spaces, and text far apart on the same line (two cards side by
 * side) with " | ".
 */
export function pageText(items: readonly PdfTextItem[]): string {
  const words = items
    .map((item) => ({ item, str: item.str.replace(ICON_GLYPHS, '').trim() }))
    .filter(({ str }) => str !== '')
    .map(({ item, str }) => ({
      str,
      x: item.transform[4] ?? 0,
      y: item.transform[5] ?? 0,
      width: item.width,
      height: Math.max(1, item.height || Math.abs(item.transform[3] ?? 0))
    }))
    .sort((a, b) => b.y - a.y || a.x - b.x)
  const lines: (typeof words)[] = []
  for (const word of words) {
    const line = lines[lines.length - 1]
    const ref = line?.[0]
    if (ref && Math.abs(ref.y - word.y) <= Math.max(1.5, Math.min(ref.height, word.height) * 0.5))
      line.push(word)
    else lines.push([word])
  }
  return lines
    .map((line) => {
      const sorted = [...line].sort((a, b) => a.x - b.x)
      let out = ''
      let end = -Infinity
      for (const word of sorted) {
        if (out) out += word.x - end > word.height * COLUMN_GAP ? ' | ' : ' '
        out += word.str
        end = word.x + word.width
      }
      return out
    })
    .join('\n')
}

/** pdf.js, loaded on first use, with its bundled worker. */
export async function loadPdfjs(): Promise<typeof import('pdfjs-dist/legacy/build/pdf.mjs')> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const worker = await import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default
  return pdfjs
}
