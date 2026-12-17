import { useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import type { AskAttachment } from '@shared/ipc'
import type { PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { useTranslation } from '../../i18n'
import { loadPdfjs } from '../../pdf'
import { ImageViewer } from '../chat/ImageViewer'
import { Codicon } from '../icons'
import Markdown, { MarkdownMediaContext } from '../Markdown'
import AskChart from './AskChart'

/** The most of a text file shown. */
const TEXT_BYTES = 256 * 1024
const TABLE_ROWS = 200
/** The widest a PDF page is drawn, in CSS pixels. */
const PDF_WIDTH = 860

function hostOf(url?: string): string {
  try {
    return new URL(url ?? '').host
  } catch {
    return ''
  }
}

function extOf(name?: string): string {
  const file = (name ?? '').split(/[?#]/)[0].split('/').pop() ?? ''
  return file.includes('.') ? (file.split('.').pop() ?? '').toLowerCase() : ''
}

/** A file's size, such as 2.1 MB. */
export function sizeText(bytes: number, locale: string): string {
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: unit ? 1 : 0 }).format(value)} ${units[unit]}`
}

/** Rows of delimited text (CSV, TSV), with quoted fields; at most `most` of them. */
export function parseDelimited(text: string, delimiter: string, most: number): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c !== '"') field += c
      else if (text[i + 1] === '"') {
        field += '"'
        i++
      } else quoted = false
    } else if (c === '"' && field === '') quoted = true
    else if (c === delimiter) {
      row.push(field)
      field = ''
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++
      row.push(field)
      field = ''
      rows.push(row)
      row = []
      if (rows.length >= most) return rows
    } else field += c
  }
  if (field !== '' || row.length) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

/** Lyrics without their timings (`[01:02.50]`) and tags (`[ar:…]`). */
export function lyricsOf(lrc: string): string {
  return lrc
    .split(/\r?\n/)
    .filter((line) => !/^\s*\[[a-z]+:[^\]]*\]\s*$/i.test(line))
    .map((line) => line.replace(/\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/g, '').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** A web file that loads only once the user asks: no app named its address. */
function AskFirst({
  attachment,
  onShow
}: {
  attachment: AskAttachment
  onShow: () => void
}): JSX.Element {
  const { t } = useTranslation('ask')
  return (
    <div className="ask-media-ask">
      <Codicon name="globe" />
      <span>{t('media.askFirst', { host: hostOf(attachment.webUrl) })}</span>
      <button type="button" className="btn btn--sm" onClick={onShow}>
        {t('media.show')}
      </button>
    </div>
  )
}

function Failed(): JSX.Element {
  const { t } = useTranslation('ask')
  return (
    <p className="ask-media-failed">
      <Codicon name="warning" /> {t('media.failed')}
    </p>
  )
}

function Picture({ attachment }: { attachment: AskAttachment }): JSX.Element {
  const { t } = useTranslation('ask')
  const [viewing, setViewing] = useState(false)
  const [failed, setFailed] = useState(false)
  if (failed || !attachment.url) return <Failed />
  return (
    <>
      <button
        type="button"
        className="ask-media-picture"
        onClick={() => setViewing(true)}
        aria-label={t('media.enlarge', { title: attachment.title })}
      >
        <img
          src={attachment.url}
          alt={attachment.title}
          loading="lazy"
          onError={() => setFailed(true)}
        />
      </button>
      {viewing && <ImageViewer images={[attachment.url]} onClose={() => setViewing(false)} />}
    </>
  )
}

function Song({ attachment }: { attachment: AskAttachment }): JSX.Element {
  const [played, setPlayed] = useState(false)
  const [failed, setFailed] = useState(false)
  const cover =
    attachment.cover && (!attachment.cover.askFirst || played) ? attachment.cover.url : null
  return (
    <div className="ask-media-song">
      <div className="ask-media-cover">
        {cover ? <img src={cover} alt="" /> : <Codicon name="music" />}
      </div>
      <div className="ask-media-song-body">
        <span className="ask-media-title">{attachment.title}</span>
        {attachment.caption && <span className="ask-media-caption">{attachment.caption}</span>}
        {failed ? (
          <Failed />
        ) : (
          <audio
            controls
            preload={attachment.askFirst ? 'none' : 'metadata'}
            src={attachment.url}
            onPlay={() => setPlayed(true)}
            onError={() => setFailed(true)}
          />
        )}
      </div>
    </div>
  )
}

function Video({ attachment }: { attachment: AskAttachment }): JSX.Element {
  const [failed, setFailed] = useState(false)
  if (failed) return <Failed />
  return (
    <video
      className="ask-media-video"
      controls
      preload={attachment.askFirst ? 'none' : 'metadata'}
      poster={attachment.cover && !attachment.cover.askFirst ? attachment.cover.url : undefined}
      src={attachment.url}
      onError={() => setFailed(true)}
    />
  )
}

function Pdf({ attachment }: { attachment: AskAttachment }): JSX.Element {
  const { t } = useTranslation('ask')
  const canvas = useRef<HTMLCanvasElement | null>(null)
  const doc = useRef<PDFDocumentProxy | null>(null)
  const [pages, setPages] = useState(0)
  const [page, setPage] = useState(1)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    let destroy: (() => Promise<void>) | null = null
    void (async () => {
      try {
        const response = await fetch(attachment.url ?? '')
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const data = new Uint8Array(await response.arrayBuffer())
        const pdfjs = await loadPdfjs()
        const task = pdfjs.getDocument({ data })
        destroy = () => task.destroy()
        const loaded = await task.promise
        if (cancelled) return
        doc.current = loaded
        setPages(loaded.numPages)
      } catch {
        if (!cancelled) setFailed(true)
      }
    })()
    return () => {
      cancelled = true
      doc.current = null
      void destroy?.()
    }
  }, [attachment.url])

  useEffect(() => {
    const pdf = doc.current
    const target = canvas.current
    if (!pdf || !target || pages === 0) return
    let render: { cancel: () => void; promise: Promise<void> } | null = null
    let cancelled = false
    void (async () => {
      const shown = await pdf.getPage(page)
      if (cancelled) return
      const base = shown.getViewport({ scale: 1 })
      const width = Math.min(target.parentElement?.clientWidth || PDF_WIDTH, PDF_WIDTH)
      const ratio = window.devicePixelRatio || 1
      const viewport = shown.getViewport({ scale: (width / base.width) * ratio })
      target.width = Math.round(viewport.width)
      target.height = Math.round(viewport.height)
      target.style.width = `${Math.round(viewport.width / ratio)}px`
      const ctx = target.getContext('2d')
      if (!ctx) return
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, target.width, target.height)
      render = shown.render({ canvas: target, canvasContext: ctx, viewport })
      await render.promise
    })().catch(() => {})
    return () => {
      cancelled = true
      render?.cancel()
    }
  }, [page, pages])

  if (failed) return <Failed />
  return (
    <div className="ask-media-pdf">
      <div className="ask-media-page">
        <canvas ref={canvas} aria-label={t('media.page', { page, pages: pages || 1 })} />
      </div>
      {pages > 1 && (
        <div className="ask-media-pager">
          <button
            type="button"
            className="btn btn--sm btn--ghost"
            disabled={page <= 1}
            onClick={() => setPage((p) => p - 1)}
            aria-label={t('media.previous')}
          >
            <Codicon name="chevron-left" />
          </button>
          <span>{t('media.page', { page, pages })}</span>
          <button
            type="button"
            className="btn btn--sm btn--ghost"
            disabled={page >= pages}
            onClick={() => setPage((p) => p + 1)}
            aria-label={t('media.next')}
          >
            <Codicon name="chevron-right" />
          </button>
        </div>
      )}
    </div>
  )
}

function Table({ rows }: { rows: string[][] }): JSX.Element {
  const [head, ...body] = rows
  return (
    <div className="md md-table-wrap">
      <table>
        <thead>
          <tr>
            {head?.map((cell, i) => (
              <th key={i}>{cell}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.map((row, i) => (
            <tr key={i}>
              {row.map((cell, j) => (
                <td key={j}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function Text({ attachment }: { attachment: AskAttachment }): JSX.Element {
  const { t, i18n } = useTranslation('ask')
  const [text, setText] = useState<{ body: string; total: number; read: number } | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    fetch(attachment.url ?? '', {
      headers: { Range: `bytes=0-${TEXT_BYTES - 1}` },
      signal: controller.signal
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const bytes = new Uint8Array(await response.arrayBuffer())
        const total = Number(response.headers.get('content-range')?.split('/')[1]) || bytes.length
        const body = new TextDecoder('utf-8')
          .decode(bytes)
          .replace(/^\uFEFF/, '')
          .replace(/\uFFFD+$/, '')
        setText({ body, total, read: bytes.length })
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => controller.abort()
  }, [attachment.url])

  const ext = extOf(attachment.name ?? attachment.webUrl)
  const shown = useMemo((): ReactNode => {
    if (!text) return null
    const { body } = text
    if (ext === 'md' || ext === 'markdown') {
      return (
        <MarkdownMediaContext.Provider value={null}>
          <Markdown>{body}</Markdown>
        </MarkdownMediaContext.Provider>
      )
    }
    if (ext === 'csv' || ext === 'tsv')
      return <Table rows={parseDelimited(body, ext === 'tsv' ? '\t' : ',', TABLE_ROWS + 1)} />
    if (ext === 'lrc') return <p className="ask-media-lyrics">{lyricsOf(body)}</p>
    if (ext === 'json') {
      let pretty = body
      try {
        pretty = JSON.stringify(JSON.parse(body), null, 2)
      } catch {
        // Cut short, or not JSON after all: as it is.
      }
      return <pre className="ask-media-pre">{pretty}</pre>
    }
    return <pre className="ask-media-pre">{body}</pre>
  }, [ext, text])

  if (failed) return <Failed />
  if (!text) return <p className="ask-media-loading">{t('media.loading')}</p>
  return (
    <div className="ask-media-text">
      {shown}
      {text.total > text.read && (
        <p className="ask-media-note">
          {t('media.textStart', {
            shown: sizeText(text.read, i18n.language),
            size: sizeText(text.total, i18n.language)
          })}
        </p>
      )}
    </div>
  )
}

const DOCUMENT_TYPES: Record<string, 'word' | 'excel' | 'powerpoint'> = {
  docx: 'word',
  doc: 'word',
  rtf: 'word',
  odt: 'word',
  xlsx: 'excel',
  xls: 'excel',
  ods: 'excel',
  pptx: 'powerpoint',
  ppt: 'powerpoint',
  odp: 'powerpoint'
}

function Document({ attachment }: { attachment: AskAttachment }): JSX.Element {
  const { t, i18n } = useTranslation('ask')
  const type = DOCUMENT_TYPES[extOf(attachment.name ?? attachment.webUrl)]
  const label = type ? t(`media.doc.${type}` as const) : t('media.doc.other')
  return (
    <div className="ask-media-doc">
      <Codicon name="file" />
      <div className="ask-media-doc-body">
        <span className="ask-media-title">{attachment.title}</span>
        <span className="ask-media-caption">
          {[label, attachment.size ? sizeText(attachment.size, i18n.language) : null]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </div>
    </div>
  )
}

/** Open the file, show it in its folder, or open a web file in the browser. */
function Actions({ attachment }: { attachment: AskAttachment }): JSX.Element | null {
  const { t } = useTranslation('ask')
  const [error, setError] = useState<string | null>(null)
  const url = attachment.url
  if (!url) return null
  const open = (reveal: boolean): void => {
    setError(null)
    window.api.ask.openMedia(url, reveal).catch((reason: unknown) => {
      setError(reason instanceof Error ? reason.message : String(reason))
    })
  }
  return (
    <span className="ask-media-actions">
      {attachment.from === 'web' ? (
        <button
          type="button"
          className="ask-media-action"
          onClick={() => open(false)}
          title={t('media.openInBrowser')}
        >
          <Codicon name="link-external" />
          <span>{t('media.openInBrowser')}</span>
        </button>
      ) : (
        <>
          <button
            type="button"
            className="ask-media-action"
            onClick={() => open(false)}
            title={t('media.open')}
          >
            <Codicon name="go-to-file" />
            <span>{t('media.open')}</span>
          </button>
          <button
            type="button"
            className="ask-media-action"
            onClick={() => open(true)}
            title={t('media.showInFolder')}
          >
            <Codicon name="folder-opened" />
            <span>{t('media.showInFolder')}</span>
          </button>
        </>
      )}
      {error && <span className="ask-media-error">{error}</span>}
    </span>
  )
}

/** Something an answer shows: a picture, audio or video to play, a PDF, text, a document or a chart. */
export default function AskMedia({
  attachment
}: {
  attachment: AskAttachment
}): JSX.Element | null {
  const { t } = useTranslation('ask')
  const { kind } = attachment
  // Audio and video load only once the user presses play.
  const [asked, setAsked] = useState(!attachment.askFirst || kind === 'audio' || kind === 'video')
  if (kind === 'chart') {
    return attachment.chart ? <AskChart chart={attachment.chart} title={attachment.title} /> : null
  }
  const place =
    attachment.from === 'web'
      ? t('media.fromWeb', { host: hostOf(attachment.webUrl) })
      : attachment.app
        ? t('media.fromApp', { app: attachment.app })
        : null
  const body = !asked ? (
    <AskFirst attachment={attachment} onShow={() => setAsked(true)} />
  ) : kind === 'image' ? (
    <Picture attachment={attachment} />
  ) : kind === 'audio' ? (
    <Song attachment={attachment} />
  ) : kind === 'video' ? (
    <Video attachment={attachment} />
  ) : kind === 'pdf' ? (
    <Pdf attachment={attachment} />
  ) : kind === 'text' ? (
    <Text attachment={attachment} />
  ) : (
    <Document attachment={attachment} />
  )
  const titled = kind !== 'audio' && kind !== 'document'
  return (
    <figure className={`ask-media ask-media--${kind}`}>
      {body}
      <figcaption className="ask-media-foot">
        {titled && <span className="ask-media-title">{attachment.title}</span>}
        {titled && attachment.caption && (
          <span className="ask-media-caption">{attachment.caption}</span>
        )}
        {place && <span className="ask-media-place">{place}</span>}
        <Actions attachment={attachment} />
      </figcaption>
    </figure>
  )
}
