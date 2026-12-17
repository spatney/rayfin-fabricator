import {
  Children,
  createContext,
  isValidElement,
  memo,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type JSX,
} from 'react'
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { useTranslation } from '../i18n'
import { highlightCode } from '../syntax'
import { Codicon } from './icons'
import './markdown.css'

/**
 * Lets Markdown inside the chat turn project file references — inline code
 * like `src/App.tsx` or relative links — into links that open the Code tab.
 * Without a provider (Advisor, Plan cards) references render as plain code.
 */
export interface MarkdownLinks {
  resolveFile: (text: string) => string | null
  openFile: (path: string) => void
}

export const MarkdownLinksContext = createContext<MarkdownLinks | null>(null)

/**
 * Lets Markdown show what an Ask answer shows: `![title](attachment:<id>)`
 * becomes the attachment, in place, and any other picture a link. Without a
 * provider, Markdown renders as it always does.
 */
export interface MarkdownMedia {
  /** What `attachment:<id>` names, shown; null when there's no such thing. */
  render: (id: string, alt: string) => ReactNode | null
}

export const MarkdownMediaContext = createContext<MarkdownMedia | null>(null)

const ATTACHMENT = /^attachment:([A-Za-z0-9_-]{1,64})$/

/** react-markdown's URL rule, keeping `attachment:` links for the media. */
function keepAttachments(url: string): string {
  return ATTACHMENT.test(url) ? url : defaultUrlTransform(url)
}

/** Code blocks longer than this start collapsed. */
const COLLAPSE_AFTER_LINES = 18

/** Pull the raw text + language hint out of a fenced/indented code block. */
function extractCode(children: ReactNode): { text: string; lang?: string } {
  const child = Array.isArray(children) ? children[0] : children
  if (isValidElement(child)) {
    const props = child.props as { className?: string; children?: ReactNode }
    const lang = /language-([\w+-]+)/.exec(props.className ?? '')?.[1]
    return { text: String(props.children ?? '').replace(/\n+$/, ''), lang }
  }
  return { text: String(child ?? '').replace(/\n+$/, '') }
}

function CodeBlock({ text, lang }: { text: string; lang?: string }): JSX.Element {
  const { t } = useTranslation('chat')
  const lines = text.split('\n').length
  const [copied, setCopied] = useState(false)
  const [wrap, setWrap] = useState(false)
  // A little slack so a block just over the limit doesn't hide one line.
  const [expanded, setExpanded] = useState(lines <= COLLAPSE_AFTER_LINES + 4)
  const timer = useRef<number | null>(null)
  useEffect(
    () => () => {
      if (timer.current != null) window.clearTimeout(timer.current)
    },
    []
  )
  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      if (timer.current != null) window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => setCopied(false), 1200)
    } catch {
      /* clipboard unavailable — ignore */
    }
  }
  const hl = highlightCode(text, lang)
  return (
    <div className={`md-codeblock${wrap ? ' is-wrap' : ''}${expanded ? '' : ' is-collapsed'}`}>
      <div className="md-codeblock-head">
        <span className="md-codeblock-lang">{hl?.label ?? lang ?? t('code.text')}</span>
        <span className="md-codeblock-tools">
          <button
            type="button"
            className={`md-codeblock-btn${wrap ? ' is-on' : ''}`}
            onClick={() => setWrap((w) => !w)}
            aria-pressed={wrap}
            title={wrap ? t('code.noWrapLines') : t('code.wrapLines')}
            aria-label={t('code.wrapLines')}
          >
            <Codicon name="word-wrap" />
          </button>
          <button
            type="button"
            className="md-codeblock-btn"
            onClick={copy}
            title={t('code.copyCode')}
            aria-label={t('code.copyCode')}
          >
            <Codicon name={copied ? 'check' : 'copy'} />{' '}
            {copied ? t('actions.copied') : t('actions.copy')}
          </button>
        </span>
      </div>
      <pre className="md-codeblock-pre">
        {hl ? (
          <code className="hljs" dangerouslySetInnerHTML={{ __html: hl.html }} />
        ) : (
          <code className="hljs">{text}</code>
        )}
      </pre>
      {!expanded && (
        <button type="button" className="md-codeblock-more" onClick={() => setExpanded(true)}>
          {t('code.showAll', { count: lines })}
        </button>
      )}
    </div>
  )
}

const CALLOUTS = {
  note: { title: 'markdown.note', icon: 'info' },
  tip: { title: 'markdown.tip', icon: 'lightbulb' },
  important: { title: 'markdown.important', icon: 'report' },
  warning: { title: 'markdown.warning', icon: 'warning' },
  caution: { title: 'markdown.caution', icon: 'error' }
} as const

type CalloutKind = keyof typeof CALLOUTS
const CALLOUT_RE = /^\s*\[!(note|tip|important|warning|caution)\]\s*/i

/** GitHub alert syntax (`> [!NOTE]`) → a callout; ordinary quotes pass through. */
function Blockquote({ children }: { children?: ReactNode }): JSX.Element {
  const { t } = useTranslation('chat')
  const kids = Children.toArray(children).filter((c) => !(typeof c === 'string' && !c.trim()))
  const first = kids[0]
  if (isValidElement(first)) {
    const para = first as ReactElement<{ children?: ReactNode }>
    const parts = Children.toArray(para.props.children)
    const head = parts[0]
    const m = typeof head === 'string' ? CALLOUT_RE.exec(head) : null
    if (m) {
      const kind = m[1].toLowerCase() as CalloutKind
      const rest = [(head as string).slice(m[0].length), ...parts.slice(1)].filter(
        (p) => !(typeof p === 'string' && !p.trim())
      )
      return (
        <div className={`md-callout md-callout--${kind}`} role="note">
          <div className="md-callout-title">
            <Codicon name={CALLOUTS[kind].icon} /> {t(CALLOUTS[kind].title)}
          </div>
          {rest.length > 0 && <p>{rest}</p>}
          {kids.slice(1)}
        </div>
      )
    }
  }
  return <blockquote>{children}</blockquote>
}

function InlineCode({ children }: { children?: ReactNode }): JSX.Element {
  const { t } = useTranslation('chat')
  const links = useContext(MarkdownLinksContext)
  const text = Children.toArray(children).join('')
  const file = links?.resolveFile(text)
  if (links && file) {
    return (
      <button
        type="button"
        className="md-code-inline md-file-link"
        onClick={() => links.openFile(file)}
        title={t('files.openInCode', { path: file })}
      >
        {text}
      </button>
    )
  }
  return <code className="md-code-inline">{children}</code>
}

function Link({ href, children }: { href?: string; children?: ReactNode }): JSX.Element {
  const { t } = useTranslation('chat')
  const links = useContext(MarkdownLinksContext)
  const relative = Boolean(href) && !/^[a-z][a-z0-9+.-]*:/i.test(href!) && !href!.startsWith('#')
  const file = relative ? links?.resolveFile(decodeURIComponent(href!)) : null
  return (
    <a
      href={href}
      title={file ? t('files.openInCode', { path: file }) : href}
      onClick={(e) => {
        e.preventDefault()
        if (file) links?.openFile(file)
        else if (href) void window.api.openExternal(href)
      }}
    >
      {children}
    </a>
  )
}

const components: Components = {
  // Open links in the user's default browser (or project files in the Code tab).
  a({ href, children }) {
    return <Link href={href}>{children}</Link>
  },
  blockquote({ children }) {
    return <Blockquote>{children}</Blockquote>
  },
  // Wide tables scroll inside their own frame instead of the whole message.
  table({ children }) {
    return (
      <div className="md-table-wrap">
        <table>{children}</table>
      </div>
    )
  },
  // Fenced/indented code → styled block with copy / wrap / collapse. The inner
  // `code` element is not rendered here, so the `code` override below only
  // affects inline code.
  pre({ children }) {
    const { text, lang } = extractCode(children)
    return <CodeBlock text={text} lang={lang} />
  },
  code({ children }) {
    return <InlineCode>{children}</InlineCode>
  }
}

/** An `attachment:` picture: what the answer shows there. */
function Attachment({ id, alt }: { id: string; alt: string }): JSX.Element | null {
  const media = useContext(MarkdownMediaContext)
  return <>{media?.render(id, alt) ?? null}</>
}

/** The components with the media: attachments in place, and other pictures as links. */
const mediaComponents: Components = {
  ...components,
  img({ src, alt }) {
    const id = typeof src === 'string' ? ATTACHMENT.exec(src)?.[1] : undefined
    if (id) return <Attachment id={id} alt={alt ?? ''} />
    return typeof src === 'string' && src ? <Link href={src}>{alt || src}</Link> : <>{alt}</>
  },
  // A paragraph that holds an attachment can't be a <p>: the attachment is a block.
  p({ node, children }) {
    const holds = node?.children.some(
      (child) =>
        child.type === 'element' &&
        child.tagName === 'img' &&
        typeof child.properties?.src === 'string' &&
        ATTACHMENT.test(child.properties.src)
    )
    return holds ? <div className="md-media">{children}</div> : <p>{children}</p>
  }
}

/** Render assistant chat text as sanitized GitHub-flavored markdown. */
function Markdown({ children }: { children: string }): JSX.Element {
  const media = useContext(MarkdownMediaContext)
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={media ? mediaComponents : components}
        urlTransform={media ? keepAttachments : undefined}
      >
        {children}
      </ReactMarkdown>
    </div>
  )
}

// Memoized: assistant turns re-render on every streamed token, but a given text
// segment's markdown only needs re-parsing when its own string changes. Skipping
// unchanged segments avoids re-running react-markdown + highlight.js needlessly.
export default memo(Markdown)
