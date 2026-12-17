// Files attached to an Ask question. Fabricator keeps a copy of each (see
// `services/ask/uploads.rs`); the renderer reads what Rust can't: a PDF's text,
// with pdf.js, and the pictures the model sees, made small enough on a canvas.
import { useCallback, useEffect, useRef, useState } from 'react'
import type { AskFile, AskPrepared } from '@shared/ipc'
import { errorMessage } from '../../errorReport'
import { loadImage, MAX_IMAGE_DIM, readAsDataUrl } from '../chat/images'
import { loadPdfjs, pageText, type PdfTextItem } from '../../pdf'

/** Files attached to one question. */
export const MAX_FILES = 10
/** The largest file pasted: its bytes cross to Fabricator whole. */
export const MAX_PASTED_MB = 25
/** A picture the model sees as it is, when it's no bigger than this and of these types. */
const AS_IS_BYTES = 4 * 1024 * 1024
const AS_IS_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']
/** A picture copy bigger than this is sent as a JPEG instead. */
const PNG_MOST = 6 * 1024 * 1024
/** A PDF's pages read, and those the model sees when it has next to no text (a scan). */
const PDF_PAGES = 2000
const SCANNED_CHARS = 200
const PAGE_PICTURES = 4
const PAGE_DIM = 1600

async function bytesOf(url: string): Promise<ArrayBuffer> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`The file couldn't be read (HTTP ${response.status}).`)
  return response.arrayBuffer()
}

/** `source` drawn at most `most` pixels on its longest side, on white when it's a JPEG. */
function drawn(
  source: CanvasImageSource,
  width: number,
  height: number,
  most: number
): HTMLCanvasElement {
  const fit = Math.min(1, most / Math.max(width, height, 1))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width * fit))
  canvas.height = Math.max(1, Math.round(height * fit))
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Fabricator couldn’t draw the picture.')
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
  return canvas
}

function jpegOf(canvas: HTMLCanvasElement): string {
  const ctx = canvas.getContext('2d')
  if (ctx) {
    ctx.globalCompositeOperation = 'destination-over'
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
  }
  return canvas.toDataURL('image/jpeg', 0.88)
}

/** What the model sees of a picture: itself when it's small enough, else a smaller copy. */
async function picture(file: AskFile): Promise<AskPrepared> {
  const blob = new Blob([await bytesOf(file.url ?? '')], { type: file.mime })
  const local = URL.createObjectURL(blob)
  try {
    const img = await loadImage(local)
    // An SVG without a size of its own draws at this size.
    const width = img.naturalWidth || 1024
    const height = img.naturalHeight || 1024
    const small = width <= MAX_IMAGE_DIM && height <= MAX_IMAGE_DIM
    if (small && file.size <= AS_IS_BYTES && AS_IS_TYPES.includes(file.mime))
      return { pictures: [] }
    const canvas = drawn(img, width, height, MAX_IMAGE_DIM)
    const png = canvas.toDataURL('image/png')
    return { pictures: [png.length <= PNG_MOST ? png : jpegOf(canvas)] }
  } finally {
    URL.revokeObjectURL(local)
  }
}

/** A PDF's text, page by page, and pictures of its first pages when it has next to no text. */
async function pdf(file: AskFile): Promise<AskPrepared> {
  const data = new Uint8Array(await bytesOf(file.url ?? ''))
  const pdfjs = await loadPdfjs()
  const task = pdfjs.getDocument({ data })
  const doc = await task.promise
  try {
    const pages: string[] = []
    let chars = 0
    for (let n = 1; n <= Math.min(doc.numPages, PDF_PAGES); n++) {
      const page = await doc.getPage(n)
      const content = await page.getTextContent()
      const items = content.items.flatMap((item): PdfTextItem[] =>
        'str' in item
          ? [{ str: item.str, transform: item.transform, width: item.width, height: item.height }]
          : []
      )
      const text = pageText(items)
      pages.push(text)
      chars += text.trim().length
      page.cleanup()
    }
    const pictures: string[] = []
    if (chars < SCANNED_CHARS) {
      for (let n = 1; n <= Math.min(doc.numPages, PAGE_PICTURES); n++) {
        const page = await doc.getPage(n)
        const base = page.getViewport({ scale: 1 })
        const viewport = page.getViewport({
          scale: PAGE_DIM / Math.max(base.width, base.height, 1)
        })
        const canvas = document.createElement('canvas')
        canvas.width = Math.round(viewport.width)
        canvas.height = Math.round(viewport.height)
        const ctx = canvas.getContext('2d')
        if (!ctx) break
        ctx.fillStyle = '#ffffff'
        ctx.fillRect(0, 0, canvas.width, canvas.height)
        // Drawn as for printing, which doesn't wait for the window to paint: a
        // minimized one never does.
        await page.render({ canvas, canvasContext: ctx, viewport, intent: 'print' }).promise
        pictures.push(canvas.toDataURL('image/jpeg', 0.85))
        page.cleanup()
      }
    }
    return { pages, pictures }
  } finally {
    await task.destroy()
  }
}

/**
 * Read what Fabricator can't of an attached file (a PDF's text, the pictures
 * the model sees), and have it keep that. A file that needs nothing comes back
 * as it is.
 */
export async function prepareFile(file: AskFile): Promise<AskFile> {
  if (!file.preparing) return file
  let prepared: AskPrepared
  try {
    prepared =
      file.kind === 'pdf' ? await pdf(file) : file.kind === 'image' ? await picture(file) : {}
  } catch (reason) {
    prepared = { failed: errorMessage(reason, 'Fabricator couldn’t read it.') }
  }
  return window.api.ask.prepareFile(file.id, prepared)
}

/** A file in the box, before its question is asked. */
export interface PendingFile {
  /** Its id, once attached; a key of its own while it's on its way. */
  key: string
  name: string
  file?: AskFile
  /** Being attached, or read. */
  busy: boolean
}

export interface AskFilesBox {
  files: PendingFile[]
  /** Some file is still being attached or read. */
  busy: boolean
  /** Attach the files at `paths`: picked, or dropped. */
  addPaths: (paths: string[]) => void
  /** Attach pasted files. */
  addPasted: (files: File[]) => void
  remove: (key: string) => void
  /** The files attached, for the question being asked; the box empties. */
  take: () => AskFile[]
  /** The ids of the files in the box. */
  ids: () => string[]
}

/** What the box tells the user when a file can't go in. */
export interface AskFilesMessages {
  /** More than {@link MAX_FILES} files. */
  tooMany: string
  /** A pasted file bigger than {@link MAX_PASTED_MB}. */
  tooBig: (name: string) => string
}

/**
 * The files in the question box: attached as soon as they're picked, pasted or
 * dropped, and read while the question is written. `onProblem` hears why a
 * file couldn't be attached.
 */
export function useAskFiles(
  onProblem: (message: string) => void,
  messages: AskFilesMessages
): AskFilesBox {
  const [files, setFiles] = useState<PendingFile[]>([])
  const filesRef = useRef(files)
  filesRef.current = files
  const problemRef = useRef(onProblem)
  problemRef.current = onProblem
  const messagesRef = useRef(messages)
  messagesRef.current = messages
  const removed = useRef(new Set<string>())
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  /** Put `next` in the box in place of `key`'s, or at its end. */
  const put = useCallback((key: string, next: PendingFile): void => {
    if (!mounted.current || removed.current.has(key)) return
    setFiles((prev) =>
      prev.some((f) => f.key === key)
        ? prev.map((f) => (f.key === key ? next : f))
        : [...prev, next]
    )
  }, [])

  const drop = useCallback((key: string): void => {
    if (!mounted.current) return
    setFiles((prev) => prev.filter((f) => f.key !== key))
  }, [])

  /** Read an attached file, unless it was taken off meanwhile. */
  const settle = useCallback(
    (key: string, file: AskFile): void => {
      if (removed.current.has(key)) {
        void window.api.ask.removeFiles([file.id]).catch(() => {})
        return
      }
      put(key, { key, name: file.name, file, busy: Boolean(file.preparing) })
      if (!file.preparing) return
      void prepareFile(file)
        .then((ready) => put(key, { key, name: ready.name, file: ready, busy: false }))
        .catch((reason) => {
          problemRef.current(errorMessage(reason, file.name))
          put(key, { key, name: file.name, file: { ...file, preparing: false }, busy: false })
        })
    },
    [put]
  )

  /** Room for `wanted` more files; says so when there's less. */
  const room = useCallback((wanted: number): number => {
    const left = Math.max(0, MAX_FILES - filesRef.current.length)
    if (wanted > left) problemRef.current(messagesRef.current.tooMany)
    return left
  }, [])

  const addPaths = useCallback(
    (paths: string[]): void => {
      const wanted = paths.filter(Boolean).slice(0, room(paths.length))
      if (wanted.length === 0) return
      const placeholders = wanted.map((path, i) => ({
        key: `adding-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 6)}`,
        name: path.split(/[\\/]/).pop() || path,
        busy: true
      }))
      setFiles((prev) => [...prev, ...placeholders])
      void window.api.ask
        .addFiles(wanted)
        .then(({ files: added, problems }) => {
          for (const problem of problems) problemRef.current(problem)
          // Each file kept takes the place of the one with its name; the rest go.
          const left = [...added]
          for (const placeholder of placeholders) {
            const at = left.findIndex((f) => f.name === placeholder.name)
            if (at >= 0) settle(placeholder.key, left.splice(at, 1)[0])
            else drop(placeholder.key)
          }
          for (const file of left) settle(`added-${file.id}`, file)
        })
        .catch((reason) => {
          problemRef.current(errorMessage(reason, ''))
          for (const placeholder of placeholders) drop(placeholder.key)
        })
    },
    [drop, room, settle]
  )

  const addPasted = useCallback(
    (pasted: File[]): void => {
      for (const file of pasted.slice(0, room(pasted.length))) {
        const name = file.name || 'pasted'
        if (file.size > MAX_PASTED_MB * 1024 * 1024) {
          problemRef.current(messagesRef.current.tooBig(name))
          continue
        }
        const key = `paste-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        setFiles((prev) => [...prev, { key, name, busy: true }])
        void (async () => {
          try {
            const data = await readAsDataUrl(file)
            settle(key, await window.api.ask.addFileBytes(name, data))
          } catch (reason) {
            problemRef.current(errorMessage(reason, name))
            drop(key)
          }
        })()
      }
    },
    [drop, room, settle]
  )

  const remove = useCallback((key: string): void => {
    const pending = filesRef.current.find((f) => f.key === key)
    if (!pending) return
    removed.current.add(key)
    setFiles((prev) => prev.filter((f) => f.key !== key))
    if (pending.file) void window.api.ask.removeFiles([pending.file.id]).catch(() => {})
  }, [])

  const take = useCallback((): AskFile[] => {
    const ready = filesRef.current.flatMap((f) => (f.file ? [f.file] : []))
    setFiles([])
    return ready
  }, [])

  const ids = useCallback(
    (): string[] => filesRef.current.flatMap((f) => (f.file ? [f.file.id] : [])),
    []
  )

  return { files, busy: files.some((f) => f.busy), addPaths, addPasted, remove, take, ids }
}
