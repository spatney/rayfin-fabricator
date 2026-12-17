import type { JSX } from 'react'
import type { AskApp, AskAppState } from '@shared/ipc'
import { useTranslation } from '../../i18n'
import { Codicon } from '../icons'

/** The apps Ask knows: where it reads each one's data, and what Copilot wrote it's for. */
export function AppsPanel({
  id,
  apps,
  loaded,
  onOpenProject,
  onFix,
  onRefresh,
  onClose
}: {
  id: string
  apps: AskApp[]
  loaded: boolean
  onOpenProject: (projectId: string) => void
  onFix: (projectId: string) => void
  onRefresh: () => void
  onClose: () => void
}): JSX.Element {
  const { t } = useTranslation('ask')
  return (
    <aside id={id} className="ask-apps" aria-label={t('apps.title')}>
      <header className="ask-apps-head">
        <div>
          <h2 className="ask-apps-title">{t('apps.title')}</h2>
          <p className="ask-apps-sub">{t('apps.sub')}</p>
        </div>
        <button
          type="button"
          className="icon-btn"
          onClick={onRefresh}
          title={t('apps.refresh')}
          aria-label={t('apps.refresh')}
        >
          <Codicon name="refresh" />
        </button>
        <button
          type="button"
          className="icon-btn"
          autoFocus
          onClick={onClose}
          title={t('apps.close')}
          aria-label={t('apps.close')}
        >
          <Codicon name="close" />
        </button>
      </header>
      {loaded && apps.length === 0 ? (
        <p className="ask-apps-empty">{t('apps.empty')}</p>
      ) : (
        <ul className="ask-apps-list">
          {apps.map((app) => (
            <AppRow key={app.projectId} app={app} onOpenProject={onOpenProject} onFix={onFix} />
          ))}
        </ul>
      )}
    </aside>
  )
}

const STATE_KEYS = {
  published: 'apps.state.published',
  local: 'apps.state.local',
  needsSetup: 'apps.state.needsSetup',
  noData: 'apps.state.noData'
} as const satisfies Record<AskAppState, string>

const STATE_TITLES = {
  published: 'apps.stateTitle.published',
  local: 'apps.stateTitle.local',
  needsSetup: 'apps.stateTitle.needsSetup',
  noData: 'apps.stateTitle.noData'
} as const satisfies Record<AskAppState, string>

function AppRow({
  app,
  onOpenProject,
  onFix
}: {
  app: AskApp
  onOpenProject: (projectId: string) => void
  onFix: (projectId: string) => void
}): JSX.Element {
  const { t } = useTranslation('ask')
  const counts = [
    t('apps.entities', { count: app.entities }),
    t('apps.functions', { count: app.functions }),
    t('apps.connectors', { count: app.connectors })
  ].join(' · ')
  return (
    <li className="ask-app">
      <div className="ask-app-row">
        <span className="ask-app-name" title={app.name}>
          {app.name}
        </span>
        <span className="ask-app-state" title={t(STATE_TITLES[app.state])}>
          <span className={`ask-dot ask-dot--${app.state}`} aria-hidden="true" />
          {t(STATE_KEYS[app.state])}
        </span>
      </div>
      <p className={`ask-app-summary${app.summary ? '' : ' is-empty'}`}>
        {app.summary ?? (app.summarizing ? t('apps.describing') : t('apps.noSummary'))}
      </p>
      <p className="ask-app-counts">{counts}</p>
      <div className="ask-app-actions">
        {app.state === 'needsSetup' && (
          <button
            type="button"
            className="btn btn--sm"
            onClick={() => onFix(app.projectId)}
            title={t('apps.fixTitle')}
          >
            <Codicon name="wrench" /> {t('apps.fix')}
          </button>
        )}
        {app.hostingUrl && (
          <button
            type="button"
            className="btn btn--sm btn--ghost"
            onClick={() => void window.api.openExternal(app.hostingUrl!)}
          >
            <Codicon name="link-external" /> {t('apps.openApp')}
          </button>
        )}
        <button
          type="button"
          className="btn btn--sm btn--ghost"
          onClick={() => onOpenProject(app.projectId)}
        >
          <Codicon name="arrow-right" /> {t('apps.open')}
        </button>
      </div>
    </li>
  )
}
