/** The details panel's frame and the parts its sections are made of. */
import { createContext, useContext, type JSX, type ReactNode } from 'react'
import { useTranslation } from '../../i18n'
import type { Issue } from '../../model/architecture'
import { CopyButton } from '../chat/CopyButton'
import { Codicon } from '../icons'

export const openUrl = (url: string): void => void window.api.openExternal(url)

/** What every panel starts with: what changed, and questions for Copilot. */
export const PanelExtras = createContext<ReactNode>(null)

export function Panel({
  kicker,
  title,
  glyph,
  onClose,
  children,
  actions
}: {
  kicker: string
  title: string
  glyph: ReactNode
  onClose: () => void
  children: ReactNode
  actions?: ReactNode
}): JSX.Element {
  const { t } = useTranslation('blueprint')
  const extras = useContext(PanelExtras)
  return (
    <aside className="bp-insp" aria-label={t('inspector.panelAria', { title })}>
      <header className="bp-insp-head">
        {glyph}
        <div className="bp-insp-titles">
          <span className="bp-insp-kicker">{kicker}</span>
          <h3 className="bp-insp-title">{title}</h3>
        </div>
        <button
          type="button"
          className="bp-insp-close"
          onClick={onClose}
          aria-label={t('inspector.close')}
          title={t('inspector.closeTitle')}
        >
          <Codicon name="close" />
        </button>
      </header>
      <div className="bp-insp-body">
        {extras}
        {children}
      </div>
      {actions && <footer className="bp-insp-actions">{actions}</footer>}
    </aside>
  )
}

export function Section({ title, children }: { title: string; children: ReactNode }): JSX.Element {
  return (
    <section className="bp-insp-section">
      <h4 className="bp-insp-h">{title}</h4>
      {children}
    </section>
  )
}

export function Facts({ rows }: { rows: [string, ReactNode | undefined | false][] }): JSX.Element {
  return (
    <dl className="bp-facts-list">
      {rows
        .filter(([, v]) => v != null && v !== false && v !== '')
        .map(([k, v]) => (
          <div key={k} className="bp-fact-row">
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
    </dl>
  )
}

export function Issues({ issues }: { issues: Issue[] }): JSX.Element | null {
  if (!issues.length) return null
  return (
    <div className="bp-issues">
      {issues.map((issue, i) => (
        <div
          key={i}
          className={`bp-issue bp-issue--${issue.tone}`}
          role={issue.tone === 'danger' ? 'alert' : undefined}
        >
          <Codicon name={issue.tone === 'info' ? 'info' : 'warning'} />
          <span>
            <Code text={issue.text} />
          </span>
        </div>
      ))}
    </div>
  )
}

/** Render `backtick` spans in short sentences as code. */
function Code({ text }: { text: string }): JSX.Element {
  const parts = text.split('`')
  return <>{parts.map((p, i) => (i % 2 ? <code key={i}>{p}</code> : <span key={i}>{p}</span>))}</>
}

export function Guid({ value }: { value: string }): JSX.Element {
  const { t } = useTranslation('blueprint')
  return (
    <span className="bp-guid">
      <code title={value}>{value}</code>
      <CopyButton text={value} compact title={t('actions.copy')} className="bp-guid-copy" />
    </span>
  )
}

export function DocLink({ href, children }: { href: string; children: ReactNode }): JSX.Element {
  return (
    <button type="button" className="bp-doclink" onClick={() => openUrl(href)}>
      <Codicon name="book" /> {children}
    </button>
  )
}

export function Glyph({ icon, tone }: { icon: string; tone: string }): JSX.Element {
  return (
    <span className={`bp-insp-glyph bp-insp-glyph--${tone}`} aria-hidden="true">
      <Codicon name={icon} />
    </span>
  )
}
