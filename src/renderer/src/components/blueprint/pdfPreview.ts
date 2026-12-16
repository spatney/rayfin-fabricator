/** Render file previews locally. Load pdf.js and its bundled worker only for PDFs. */
export async function drawPdfPages(
  data: ArrayBuffer,
  onPage: (png: string, total: number) => void,
  cancelled: () => boolean
): Promise<number> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const worker = await import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default
  const task = pdfjs.getDocument({ data: new Uint8Array(data) })
  try {
    const doc = await task.promise
    for (let n = 1; n <= doc.numPages && !cancelled(); n++) {
      const page = await doc.getPage(n)
      const base = page.getViewport({ scale: 1 })
      const viewport = page.getViewport({ scale: 1600 / base.width })
      const canvas = document.createElement('canvas')
      canvas.width = Math.round(viewport.width)
      canvas.height = Math.round(viewport.height)
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('Could not draw the page: no canvas.')
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      await page.render({ canvas, canvasContext: ctx, viewport }).promise
      if (!cancelled()) onPage(canvas.toDataURL('image/png'), doc.numPages)
      page.cleanup()
    }
    return doc.numPages
  } finally {
    await task.destroy()
  }
}
