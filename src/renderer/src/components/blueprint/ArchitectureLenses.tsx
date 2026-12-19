import type { JSX, ReactNode } from 'react'
import { useTranslation } from '../../i18n'
import type { AppArchitecture } from '../../model/architecture'
import type { PreviewTrace } from '../../pick/useTouchUp'
import { Codicon } from '../icons'
import type { ArchitectureChange, Baseline, Comparison } from './changes'
import { flowTitle, nodeTitle, type Connection } from './paths'

const LENSES = {
  overview: 'type-hierarchy-sub',
  changes: 'diff'
} as const
export type Lens = keyof typeof LENSES

export function LensPicker({
  lens,
  onPick
}: {
  lens: Lens
  onPick: (lens: Lens) => void
}): JSX.Element {
  const { t } = useTranslation('blueprint')
  return (
    <div className="seg bp-lenses" role="group" aria-label={t('lens.label')}>
      {(Object.keys(LENSES) as Lens[]).map((value) => (
        <button
          type="button"
          key={value}
          aria-pressed={value === lens}
          className={`seg-btn${value === lens ? ' seg-btn--active' : ''}`}
          onClick={() => onPick(value)}
        >
          <Codicon name={LENSES[value]} />
          {t(`lens.${value}`)}
        </button>
      ))}
    </div>
  )
}

interface Props {
  lens: Lens
  arch: AppArchitecture
  connections: Connection[]
  baseline: Baseline
  comparison: Comparison
  trace: PreviewTrace | null
  inferred: string[]
  observed: string[]
  tracing: boolean
  onOpenHistory?: () => void
  onOpenFile: (file: string, line?: number) => void
  onBaseline: (value: Baseline) => void
  onSelect: (id: string) => void
  onClose: () => void
}

type Mark = ArchitectureChange['kind'] | 'inferred' | 'observed'
export const MARK_ICONS = {
  added: 'diff-added',
  changed: 'diff-modified',
  removed: 'diff-removed',
  inferred: 'code',
  observed: 'pulse'
} as const

/** Mark both the connection and its destination, but not unrelated routes to it. */
export function lensMarks(
  lens: Lens,
  connections: Connection[],
  comparison: Comparison,
  inferred: string[],
  observed: string[]
): Map<string, Mark[]> {
  const marks = new Map<string, Mark[]>()
  const add = (id: string, mark: Mark): void => {
    const list = marks.get(id) ?? []
    list.push(mark)
    marks.set(id, list)
    const path = connections.find((c) => c.id === id)
    if (path) add(path.source.id, mark)
  }
  if (lens === 'changes' && comparison.status === 'ready') {
    for (const change of comparison.items) add(change.node, change.kind)
  } else if (lens === 'overview') {
    for (const node of observed) add(node, 'observed')
    for (const node of inferred) add(node, 'inferred')
  }
  return marks
}

function Rows({ children }: { children: ReactNode }): JSX.Element {
  return <div className="bp-lens-list">{children}</div>
}

function Row({
  title,
  note,
  icon,
  mark,
  open
}: {
  title: string
  note?: string
  icon?: string
  mark?: Mark
  open: () => void
}): JSX.Element {
  return (
    <button type="button" className="bp-list-row" onClick={open}>
      <Codicon
        name={mark ? MARK_ICONS[mark] : (icon ?? 'arrow-right')}
        className={mark && `bp-mark--${mark}`}
      />
      <span className="bp-list-text">
        <strong>{title}</strong>
        {note && <span>{note}</span>}
      </span>
      <Codicon name="chevron-right" className="bp-list-go" />
    </button>
  )
}

function Trace({
  arch,
  trace,
  inferred,
  observed,
  connections,
  tracing,
  onOpenFile,
  onSelect,
  onClose
}: Props): JSX.Element | null {
  const { t } = useTranslation('blueprint')
  if (!trace) return null
  const row = (id: string, mark: Mark): JSX.Element => {
    const path = connections.find((c) => c.id === id)
    return (
      <Row
        key={id}
        title={path ? flowTitle(path) : nodeTitle(arch, id)}
        mark={mark}
        open={() => onSelect(id)}
      />
    )
  }
  return (
    <>
      <Rows>
        {trace.selections.map(({ label, file, line }, i) =>
          file ? (
            <Row
              key={i}
              title={label}
              note={`${file}:${line}`}
              icon="go-to-file"
              open={() => onOpenFile(file, line)}
            />
          ) : (
            <p key={i} className="bp-insp-note">
              {label} · {t('trace.noFile')}
            </p>
          )
        )}
      </Rows>
      <section className="bp-insp-section">
        <h4 className="bp-insp-h">{t('trace.inferred')}</h4>
        {tracing || !inferred.length ? (
          <p className="bp-insp-note">{t(tracing ? 'status.loading' : 'trace.noMatch')}</p>
        ) : (
          <Rows>{inferred.map((id) => row(id, 'inferred'))}</Rows>
        )}
      </section>
      <section className="bp-insp-section">
        <h4 className="bp-insp-h">{t('trace.observed')}</h4>
        <p className="bp-insp-note">{t('trace.scope')}</p>
        {observed.length ? (
          <Rows>{observed.map((id) => row(id, 'observed'))}</Rows>
        ) : (
          <p className="bp-insp-note">
            {t(trace.activity ? 'trace.noActivity' : 'trace.unavailable')}
          </p>
        )}
      </section>
      <button type="button" className="btn btn--sm btn--ghost" onClick={onClose}>
        {t('trace.clear')}
      </button>
    </>
  )
}

function Changes({
  comparison,
  baseline,
  onBaseline,
  onSelect,
  onOpenHistory
}: Props): JSX.Element {
  const { t } = useTranslation('blueprint')
  return (
    <>
      <div className="seg bp-lenses" role="group" aria-label={t('changes.compare')}>
        {(['publish', 'message'] as const).map((base) => (
          <button
            type="button"
            key={base}
            aria-pressed={baseline === base}
            className={`seg-btn${baseline === base ? ' seg-btn--active' : ''}`}
            onClick={() => onBaseline(base)}
          >
            {t(`changes.${base}`)}
          </button>
        ))}
      </div>
      <div role="status" className="bp-insp-note">
        {comparison.status === 'ready'
          ? comparison.items.length
            ? t(baseline === 'publish' ? 'changes.vsPublish' : 'changes.vsMessage')
            : t('changes.empty')
          : comparison.status === 'loading'
            ? t('status.loading')
            : comparison.status === 'missing'
              ? t(baseline === 'publish' ? 'changes.noPublish' : 'changes.noMessage')
              : t('changes.error')}
      </div>
      {comparison.status === 'ready' && comparison.items.length > 0 && (
        <Rows>
          {comparison.items.map((c) => (
            <Row
              key={c.key}
              title={c.title}
              mark={c.kind}
              note={`${t(`changes.${c.kind}`)} · ${c.detail}`}
              open={() => onSelect(c.node)}
            />
          ))}
        </Rows>
      )}
      {onOpenHistory && (
        <button type="button" className="btn btn--sm btn--ghost" onClick={onOpenHistory}>
          <Codicon name="history" /> {t('changes.history')}
        </button>
      )}
    </>
  )
}

export function SelectionChanges({
  selected,
  connections,
  comparison
}: {
  selected: string
  connections: Connection[]
  comparison: Comparison
}): JSX.Element | null {
  const { t } = useTranslation('blueprint')
  if (comparison.status !== 'ready') return null
  return (
    <>
      {comparison.items.map(
        (change) =>
          (change.node === selected ||
            connections.some((c) => c.id === change.node && c.source.id === selected)) && (
            <div key={change.key} className="bp-issue">
              <Codicon name={MARK_ICONS[change.kind]} className={`bp-mark--${change.kind}`} />
              <span>
                {t(`changes.${change.kind}`)} · {change.title}
                <br />
                {change.detail}
              </span>
            </div>
          )
      )}
    </>
  )
}

export function LensPanel(props: Props): JSX.Element {
  const { t } = useTranslation('blueprint')
  const { lens, onClose } = props
  const title = lens === 'changes' ? t('lens.changes') : t('trace.title')
  return (
    <aside className="bp-insp bp-lens-panel" aria-label={title}>
      <header className="bp-insp-head">
        <span className="bp-insp-glyph">
          <Codicon name={LENSES[lens]} />
        </span>
        <h3 className="bp-insp-title bp-insp-titles">{title}</h3>
        <button
          type="button"
          className="bp-insp-close"
          aria-label={t('actions.close')}
          title={t('lens.overview')}
          onClick={onClose}
        >
          <Codicon name="close" />
        </button>
      </header>
      <div className="bp-insp-body">
        {lens === 'changes' ? <Changes {...props} /> : <Trace {...props} />}
      </div>
    </aside>
  )
}
