import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent
} from 'react'
import type { DataUse, StudioProject } from '@shared/ipc'
import { openDocs } from '../../docsLinks'
import { useSuppressPreview } from '../../overlay'
import { useModalFocus } from '../../modalFocus'
import { formatList, useTranslation } from '../../i18n'
import type { WorkspaceUse } from '../../fabric'
import { rememberConnectedFrom, type DataKind, type DataSource } from '../../fabricData'
import { keyOf, rememberModels, type ModelAuth, type ModelSource } from '../../foundryModels'
import { Codicon } from '../icons'
import FabricTab from './FabricTab'
import ModelsTab from './ModelsTab'
import fabricSvg from '../../assets/brands/fabric.svg'
import './connect.css'

export type ConnectTab = 'data' | 'models'

const TABS: readonly ConnectTab[] = ['data', 'models']

interface Props {
  project: StudioProject
  /** The tab to open on: Fabric data unless said. */
  tab?: ConnectTab
  /** Fabric data's kind of item to show first; every kind when absent. */
  kind?: DataKind
  /** AI models' model to open on (`modelKey`), as when its chip was selected. */
  focusModel?: string
  /** The workspaces your apps deploy to, and when (recent ones are listed first). */
  appWorkspaces?: readonly WorkspaceUse[]
  /** What's already waiting in the composer, picked to start with. */
  picked?: readonly DataSource[]
  pickedModels?: readonly ModelSource[]
  onClose: () => void
  /** Put the picks in the composer, as chips sent with the next message. */
  onAdd: (sources: DataSource[], models: ModelSource[]) => void
  /** Refresh app auth after a sign-in; rejection prevents retrying with an unverified account. */
  onSignedIn?: () => Promise<void> | void
  /** Open Accounts, to switch the Azure CLI's account. */
  onOpenAccounts?: () => void
}

/**
 * Add data and AI: pick what the app should use, from two tabs. **Fabric data**
 * lists the semantic models, warehouses, SQL databases, lakehouses and data
 * agents in any workspace you can open; **AI models** lists the models deployed
 * in Microsoft Foundry that your Azure account can see. The picks wait in the
 * composer as chips; sending the message asks Copilot to add each one.
 */
export default function ConnectDialog({
  project,
  tab: initialTab = 'data',
  kind,
  focusModel,
  appWorkspaces,
  picked: initialPicked,
  pickedModels: initialModels,
  onClose,
  onAdd,
  onSignedIn,
  onOpenAccounts
}: Props): JSX.Element {
  const { t } = useTranslation('dataModel')
  useSuppressPreview()
  const titleId = useId()
  const tabsId = useId()
  const dialogRef = useModalFocus<HTMLDivElement>()
  const [tab, setTab] = useState<ConnectTab>(initialTab)
  // A tab loads when it's first shown, then stays, so switching back is instant.
  const [visited, setVisited] = useState<Record<ConnectTab, boolean>>({
    data: initialTab === 'data',
    models: initialTab === 'models'
  })
  const [data, setData] = useState<Map<string, DataSource>>(
    () => new Map((initialPicked ?? []).map((s) => [s.item.id, s]))
  )
  const [models, setModels] = useState<Map<string, ModelSource>>(
    () => new Map((initialModels ?? []).map((m) => [keyOf(m), m]))
  )
  const [busy, setBusy] = useState(false)
  const tabRefs = useRef<Record<ConnectTab, HTMLButtonElement | null>>({ data: null, models: null })
  const hadPicks = (initialPicked?.length ?? 0) + (initialModels?.length ?? 0) > 0
  const count = data.size + models.size
  const names = [
    ...[...data.values()].map((s) => s.item.name),
    ...[...models.values()].map((m) => m.deployment.name)
  ]

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  function show(next: ConnectTab): void {
    setTab(next)
    setVisited((v) => (v[next] ? v : { ...v, [next]: true }))
  }

  function onTabsKey(event: KeyboardEvent<HTMLDivElement>): void {
    const at = TABS.indexOf(tab)
    const next =
      event.key === 'ArrowRight'
        ? TABS[(at + 1) % TABS.length]
        : event.key === 'ArrowLeft'
          ? TABS[(at + TABS.length - 1) % TABS.length]
          : event.key === 'Home'
            ? TABS[0]
            : event.key === 'End'
              ? TABS[TABS.length - 1]
              : null
    if (!next) return
    event.preventDefault()
    show(next)
    tabRefs.current[next]?.focus()
  }

  const toggleData = useCallback((source: DataSource): void => {
    setData((m) => {
      const next = new Map(m)
      if (next.has(source.item.id)) next.delete(source.item.id)
      else next.set(source.item.id, source)
      return next
    })
  }, [])

  const setUses = useCallback((itemId: string, uses: DataUse[]): void => {
    setData((m) => {
      const source = m.get(itemId)
      if (!source) return m
      return new Map(m).set(itemId, { ...source, uses })
    })
  }, [])

  const toggleModel = useCallback((model: ModelSource): void => {
    setModels((m) => {
      const next = new Map(m)
      const key = keyOf(model)
      if (next.has(key)) next.delete(key)
      else next.set(key, model)
      return next
    })
  }, [])

  const setAuth = useCallback((key: string, auth: ModelAuth): void => {
    setModels((m) => {
      const model = m.get(key)
      if (!model) return m
      return new Map(m).set(key, { ...model, auth })
    })
  }, [])

  function add(): void {
    const sources = [...data.values()]
    const picks = [...models.values()]
    if (sources.length > 0) rememberConnectedFrom([...new Set(sources.map((s) => s.workspaceId))])
    if (picks.length > 0) rememberModels(picks)
    onAdd(sources, picks)
    onClose()
  }

  const canAdd = (count > 0 || hadPicks) && !busy

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal cn-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && canAdd && !e.defaultPrevented) {
            e.preventDefault()
            add()
          }
        }}
      >
        <div className="modal-header">
          <h2 id={titleId}>{t('connect.title')}</h2>
          <button
            className="btn btn--sm btn--ghost"
            onClick={onClose}
            aria-label={t('actions.close')}
          >
            ✕
          </button>
        </div>

        <div className="cn-bar">
          <div
            className="seg cn-tabs"
            role="tablist"
            aria-label={t('connect.tabs')}
            onKeyDown={onTabsKey}
          >
            {TABS.map((id) => {
              const n = id === 'data' ? data.size : models.size
              return (
                <button
                  key={id}
                  ref={(el) => {
                    tabRefs.current[id] = el
                  }}
                  type="button"
                  role="tab"
                  id={`${tabsId}-${id}`}
                  aria-selected={tab === id}
                  aria-controls={`${tabsId}-${id}-panel`}
                  tabIndex={tab === id ? 0 : -1}
                  className={`seg-btn${tab === id ? ' seg-btn--active' : ''}`}
                  onClick={() => show(id)}
                >
                  {id === 'data' ? (
                    <img src={fabricSvg} alt="" draggable={false} className="cn-tab-icon" />
                  ) : (
                    <Codicon name="sparkle" />
                  )}
                  {id === 'data' ? t('connect.tab.data') : t('connect.tab.models')}
                  {n > 0 && (
                    <span className="cn-tab-count" aria-label={t('connect.picked', { count: n })}>
                      {n}
                    </span>
                  )}
                </button>
              )
            })}
          </div>
          <p className="modal-sub cn-lead">
            {tab === 'data' ? t('connect.subtitle') : t('connect.models.subtitle')}
          </p>
        </div>

        {visited.data && (
          <div
            className="cn-panel"
            role="tabpanel"
            id={`${tabsId}-data-panel`}
            aria-labelledby={`${tabsId}-data`}
            hidden={tab !== 'data'}
          >
            <FabricTab
              project={project}
              kind={kind}
              appWorkspaces={appWorkspaces}
              picked={data}
              onToggle={toggleData}
              onUses={setUses}
              onSignedIn={onSignedIn}
              onBusy={setBusy}
            />
          </div>
        )}
        {visited.models && (
          <div
            className="cn-panel"
            role="tabpanel"
            id={`${tabsId}-models-panel`}
            aria-labelledby={`${tabsId}-models`}
            hidden={tab !== 'models'}
          >
            <ModelsTab
              project={project}
              picked={models}
              onToggle={toggleModel}
              onAuth={setAuth}
              focus={focusModel}
              onSignedIn={onSignedIn}
              onOpenAccounts={onOpenAccounts}
            />
          </div>
        )}

        <div className="modal-footer cn-footer">
          <button
            className="btn btn--sm btn--link cn-help"
            onClick={() => openDocs('addDataAndAi')}
          >
            {t('connect.help')}
          </button>
          <span
            className="cn-summary"
            aria-live="polite"
            title={count > 0 ? formatList(names) : undefined}
          >
            {count === 0
              ? t('connect.pickHint')
              : t('connect.pickedNames', { count, names: formatList(names) })}
          </span>
          {count > 0 && (
            <button
              className="btn btn--ghost btn--sm"
              onClick={() => {
                setData(new Map())
                setModels(new Map())
              }}
            >
              {t('actions.clear')}
            </button>
          )}
          <button className="btn btn--ghost" onClick={onClose}>
            {t('actions.cancel')}
          </button>
          <button className="btn btn--primary" onClick={add} disabled={!canAdd}>
            {hadPicks ? t('actions.update') : t('connect.add')}
          </button>
        </div>
      </div>
    </div>
  )
}
