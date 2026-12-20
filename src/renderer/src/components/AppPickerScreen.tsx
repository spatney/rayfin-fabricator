import { useEffect, useRef, useState, type JSX } from 'react'
import type { AppSelection } from '@shared/ipc'
import { authErrorMessage } from '../authErrors'
import { useTranslation } from '../i18n'
import { useSuppressPreview } from '../overlay'
import { useMascotInstall } from './mascot/stage'
import { displayPath } from './projectDisplay'

interface Props {
  choices: AppSelection
  onCancel: () => void
  onOpened: () => void
  onAdded: (count: number) => void
}

/** The same picker after a clone and when reopening its folder on disk. */
export default function AppPickerScreen({
  choices,
  onCancel,
  onOpened,
  onAdded
}: Props): JSX.Element {
  useSuppressPreview()
  const { t } = useTranslation('home')
  const single = choices.apps.length === 1 ? choices.apps[0] : undefined
  const review = choices.cloned || !!choices.repository
  const [selected, setSelected] = useState(
    () => new Set(single && !single.known ? [single.path] : [])
  )
  const [filter, setFilter] = useState('')
  const [busy, setBusy] = useState<'opening' | 'adding' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [log, setLog] = useState('')
  const root = useRef<HTMLDivElement>(null)
  const installing = choices.cloned && busy === 'opening'
  const mascot = useMascotInstall('clone', installing ? 'running' : 'idle', root)

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !busy) onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, onCancel])

  useEffect(() => {
    if (!choices.cloned) return
    return window.api.onProcLog((event) => {
      if (event.channel === 'clone:project') setLog((prev) => prev + event.data)
    })
  }, [choices.cloned])

  async function submit(paths: string[]): Promise<void> {
    if (busy || !paths.length) return
    setBusy(paths.length === 1 ? 'opening' : 'adding')
    setError(null)
    setLog('')
    try {
      const result = await window.api.projects.selectApps(choices.id, paths)
      if ('added' in result) {
        onAdded(result.added)
      } else if (result.ok) {
        mascot.succeed()
        onOpened()
      } else {
        setError(result.error ?? t('appPicker.failed'))
      }
    } catch (reason) {
      setError(authErrorMessage(reason, t('appPicker.failed')))
    } finally {
      setBusy(null)
    }
  }

  const query = filter.trim().toLowerCase()
  const visible = choices.apps.filter((app) =>
    `${app.name} ${app.path}`.toLowerCase().includes(query)
  )
  const available = visible.filter((app) => !app.known)
  const allSelected = available.every((app) => selected.has(app.path))
  function toggle(paths: string[], checked: boolean): void {
    const next = new Set(selected)
    for (const path of paths) {
      if (checked) next.add(path)
      else next.delete(path)
    }
    setSelected(next)
  }

  return (
    <div className="create-screen clone-screen" ref={root}>
      <div className="create-shell clone-shell">
        <header className="create-head clone-head" data-mascot-avoid="">
          <span className="clone-head-icon" aria-hidden="true">
            <span className="codicon codicon-folder-opened" />
          </span>
          <div className="create-head-text">
            <h1 className="create-title">
              {review ? t('appPicker.found', { count: choices.apps.length }) : t('appPicker.title')}
            </h1>
            <p className="create-sub">{single ? t('appPicker.review') : t('appPicker.sub')}</p>
          </div>
        </header>
        <div className="create-body clone-body" data-mascot-avoid="">
          <section className="clone-repo-panel clone-apps">
            {choices.repository && (
              <strong className="clone-repo-path">{choices.repository}</strong>
            )}
            <code className="clone-repo-path" title={choices.root}>
              {displayPath(choices.root)}
            </code>
            {!single && (
              <div className="clone-app-toolbar">
                <input
                  type="search"
                  className="field-input"
                  placeholder={t('appPicker.filter')}
                  aria-label={t('appPicker.filter')}
                  value={filter}
                  disabled={!!busy}
                  onChange={(event) => setFilter(event.target.value)}
                />
                {available.length > 0 && (
                  <button
                    className="link-btn"
                    disabled={!!busy}
                    onClick={() =>
                      toggle(
                        available.map((app) => app.path),
                        !allSelected
                      )
                    }
                  >
                    {allSelected ? t('appPicker.clear') : t('appPicker.selectAll')}
                  </button>
                )}
              </div>
            )}
            <div className="clone-repo-scroll">
              {visible.length === 0 && <p className="field-hint">{t('appPicker.noMatch')}</p>}
              {visible.map(({ path, name, known }) => {
                const label = (
                  <span className="clone-repo-main">
                    <span className="clone-repo-name">{name}</span>
                    <span className="clone-repo-path" title={path}>
                      {path === '.' ? t('appPicker.root') : path}
                    </span>
                  </span>
                )
                return known ? (
                  <div className="clone-repo clone-app-known" key={path}>
                    <span className="codicon codicon-check" aria-hidden="true" />
                    {label}
                    <span className="clone-repo-tag">{t('appPicker.known')}</span>
                    <button
                      className="btn btn--sm"
                      disabled={!!busy || selected.size > 0}
                      aria-label={t('recent.openLabel', { name })}
                      onClick={() => void submit([path])}
                    >
                      {t('actions.open')}
                    </button>
                  </div>
                ) : (
                  <label
                    key={path}
                    className={`clone-repo${selected.has(path) ? ' clone-repo--active' : ''}`}
                  >
                    {!single && (
                      <input
                        type="checkbox"
                        checked={selected.has(path)}
                        disabled={!!busy}
                        onChange={(event) => toggle([path], event.target.checked)}
                      />
                    )}
                    {label}
                  </label>
                )
              })}
            </div>
          </section>
          {review && !single && selected.size === 1 && (
            <span className="field-hint">{t('appPicker.review')}</span>
          )}
          {choices.cloned && <span className="field-hint">{t('appPicker.kept')}</span>}
          {installing && (
            <p role="status" className="clone-loading-status">
              <span className="ws-spinner" aria-hidden="true" /> {t('progress.installing')}
            </p>
          )}
          {error && (
            <div className="alert alert--error" role="alert">
              {error}
            </div>
          )}
          {(error || installing) && log && (
            <details>
              <summary>{t('progress.showDetails')}</summary>
              <pre className="log-console log-console--sm">{log}</pre>
            </details>
          )}
        </div>
        <footer className="create-foot clone-foot" data-mascot-avoid="">
          <button className="btn btn--ghost" onClick={onCancel} disabled={!!busy}>
            {t('actions.cancel')}
          </button>
          {!single?.known && (
            <button
              className="btn btn--primary"
              disabled={!!busy || selected.size === 0}
              onClick={() => void submit([...selected])}
            >
              {busy === 'opening'
                ? t('create.opening')
                : busy === 'adding'
                  ? t('appPicker.adding')
                  : selected.size > 1
                    ? t('appPicker.add', { count: selected.size })
                    : review
                      ? t('appPicker.trust')
                      : t('recent.openApp')}
            </button>
          )}
        </footer>
      </div>
    </div>
  )
}
