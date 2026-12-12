import { useEffect, useMemo, useRef, useState, type JSX } from 'react'
import type { DataUse, FabricWorkspace, StudioProject, WorkspaceDataItem } from '@shared/ipc'
import { authErrorMessage } from '../../authErrors'
import { useAzureSignIn } from '../../azureAuth'
import { translator, useTranslation } from '../../i18n'
import type { WorkspaceUse } from '../../fabric'
import {
  DATA_KINDS,
  connectedFromWorkspaces,
  connectedItemIds,
  kindOfItem,
  recentDataWorkspaces,
  usesOf,
  type DataKind,
  type DataKindInfo,
  type DataSource
} from '../../fabricData'
import { Codicon } from '../icons'
import { onListKeys } from './listKeys'

type Load<T> =
  | { status: 'loading' }
  | { status: 'needs-login' }
  | { status: 'error'; error: string }
  | { status: 'ready'; value: T }

/** Lists longer than this get a search box. */
const SEARCH_FROM = 8
const LAST_KEY = 'fabricator.connect.workspace.'

function lastWorkspace(projectId: string): string | null {
  try {
    return localStorage.getItem(LAST_KEY + projectId)
  } catch {
    return null
  }
}

function rememberWorkspace(projectId: string, workspaceId: string): void {
  try {
    localStorage.setItem(LAST_KEY + projectId, workspaceId)
  } catch {
    // A convenience.
  }
}

interface Props {
  project: StudioProject
  /** The kind of item to show first; every kind when absent. */
  kind?: DataKind
  /** The workspaces your apps deploy to, and when (recent ones are listed first). */
  appWorkspaces?: readonly WorkspaceUse[]
  picked: ReadonlyMap<string, DataSource>
  onToggle: (source: DataSource) => void
  /** A picked semantic model's uses changed. */
  onUses: (itemId: string, uses: DataUse[]) => void
  onSignedIn?: () => Promise<void> | void
  /** Fabric sign-in is running: adding waits for it. */
  onBusy?: (busy: boolean) => void
}

/**
 * Add data and AI's Fabric data tab: the workspaces you can open (the app's and
 * recent ones first), then the chosen workspace's semantic models, warehouses,
 * SQL databases, lakehouses and data agents. A semantic model can be used for
 * DAX queries, plain-language questions with Fabric IQ, or both.
 */
export default function FabricTab({
  project,
  kind,
  appWorkspaces,
  picked,
  onToggle,
  onUses,
  onSignedIn,
  onBusy
}: Props): JSX.Element {
  const { t } = useTranslation('dataModel')
  const [workspaces, setWorkspaces] = useState<Load<FabricWorkspace[]>>({ status: 'loading' })
  const [appWorkspaceId, setAppWorkspaceId] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [wsQuery, setWsQuery] = useState('')
  const [items, setItems] = useState<Record<string, Load<WorkspaceDataItem[]>>>({})
  const [filter, setFilter] = useState<DataKind | 'all'>(kind ?? 'all')
  const [query, setQuery] = useState('')
  const [connected, setConnected] = useState<Set<string>>(new Set())
  const [focus, setFocus] = useState<string | null>(null)
  const [reloadTick, setReloadTick] = useState(0)
  const [reauthing, setReauthing] = useState(false)
  const requested = useRef(new Set<string>())
  const loginSeqRef = useRef(0)
  const loginBusyRef = useRef(false)
  /** The Azure CLI is known to be signed out. Azure is optional, so this only asks. */
  const [azureSignedOut, setAzureSignedOut] = useState(false)
  const azure = useAzureSignIn(async () => {
    await onSignedIn?.()
    setAzureSignedOut(false)
  })

  useEffect(() => onBusy?.(reauthing), [reauthing, onBusy])

  // While you build, your app reads the data you add with your Azure sign-in.
  useEffect(() => {
    let alive = true
    Promise.resolve()
      .then(() => window.api.auth.check(['az']))
      .then(
        (status) => {
          if (alive) setAzureSignedOut(status.az?.signedIn === false)
        },
        () => {}
      )
    return () => {
      alive = false
    }
  }, [])

  // Your workspaces, the one this app deploys to, and what the app already uses.
  useEffect(() => {
    let alive = true
    requested.current.clear()
    setItems({})
    setWorkspaces({ status: 'loading' })
    void (async () => {
      try {
        const [res, deps] = await Promise.all([
          window.api.fabric.listWorkspaces(),
          window.api.deploy.list(project.id).catch(() => [])
        ])
        if (!alive) return
        const own =
          deps.find((d) => d.active && d.workspaceId)?.workspaceId ??
          deps.find((d) => d.workspaceId)?.workspaceId ??
          null
        setAppWorkspaceId(own)
        if (res.ok && res.workspaces) {
          setWorkspaces({ status: 'ready', value: res.workspaces })
        } else if (res.needsLogin) {
          setWorkspaces({ status: 'needs-login' })
        } else {
          setWorkspaces({
            status: 'error',
            error: res.error || translator('dataModel')('connect.errors.workspaces')
          })
        }
      } catch (reason) {
        if (alive) {
          setWorkspaces({
            status: 'error',
            error: authErrorMessage(
              reason,
              translator('dataModel')('connect.errors.workspacesRetry')
            )
          })
        }
      }
    })()
    void connectedItemIds(project.id).then((ids) => {
      if (alive) setConnected(ids)
    })
    return () => {
      alive = false
      ++loginSeqRef.current
    }
  }, [project.id, reloadTick])

  // Start where you were last, else in the workspace this app deploys to, else the most recent one.
  useEffect(() => {
    if (workspaces.status !== 'ready' || selected) return
    const all = workspaces.value
    const last = lastWorkspace(project.id)?.toLowerCase()
    const own = appWorkspaceId?.toLowerCase()
    const first =
      (last ? all.find((w) => w.id.toLowerCase() === last) : undefined) ??
      (own ? all.find((w) => w.id.toLowerCase() === own) : undefined) ??
      recentDataWorkspaces(all, appWorkspaces ?? [], connectedFromWorkspaces(), 1)[0]
    if (first) setSelected(first.id)
  }, [workspaces, appWorkspaceId, appWorkspaces, selected, project.id])

  // The items in the chosen workspace, once per workspace.
  useEffect(() => {
    if (!selected || requested.current.has(selected)) return
    const ws = selected
    requested.current.add(ws)
    setItems((m) => ({ ...m, [ws]: { status: 'loading' } }))
    window.api.fabric.listWorkspaceData(ws).then(
      (res) => {
        const next: Load<WorkspaceDataItem[]> = res.ok
          ? { status: 'ready', value: res.items }
          : res.needsLogin
            ? { status: 'needs-login' }
            : {
                status: 'error',
                error: res.error || translator('dataModel')('connect.errors.data')
              }
        setItems((m) => (requested.current.has(ws) ? { ...m, [ws]: next } : m))
      },
      (reason) => {
        const error = authErrorMessage(reason, translator('dataModel')('connect.errors.dataRetry'))
        setItems((m) =>
          requested.current.has(ws) ? { ...m, [ws]: { status: 'error', error } } : m
        )
      }
    )
  }, [selected, items])

  const all = workspaces.status === 'ready' ? workspaces.value : []
  const recent = useMemo(
    () => recentDataWorkspaces(all, appWorkspaces ?? [], connectedFromWorkspaces()),
    [all, appWorkspaces]
  )
  const wsq = wsQuery.trim().toLowerCase()
  const wsMatches = (w: FabricWorkspace): boolean =>
    !wsq || w.displayName.toLowerCase().includes(wsq)
  const others = useMemo(
    () =>
      all
        .filter((w) => !recent.includes(w))
        .sort((a, b) => a.displayName.toLowerCase().localeCompare(b.displayName.toLowerCase())),
    [all, recent]
  )
  const shownRecent = recent.filter(wsMatches)
  const shownOthers = others.filter(wsMatches)
  const current = all.find((w) => w.id === selected)
  const isApp = (w: FabricWorkspace): boolean =>
    Boolean(appWorkspaceId) && w.id.toLowerCase() === appWorkspaceId?.toLowerCase()

  const load = selected ? items[selected] : undefined
  const list = load?.status === 'ready' ? load.value : []
  const counts = useMemo(() => {
    const c: Record<string, number> = {}
    for (const item of list) {
      const k = kindOfItem(item.type)?.kind
      if (k) c[k] = (c[k] ?? 0) + 1
    }
    return c
  }, [list])
  const q = query.trim().toLowerCase()
  const shown = list.filter(
    (item) =>
      (filter === 'all' || kindOfItem(item.type)?.kind === filter) &&
      (!q || item.name.toLowerCase().includes(q))
  )
  const groups: { kind: DataKindInfo; items: WorkspaceDataItem[] }[] = DATA_KINDS.map((k) => ({
    kind: k,
    items: shown.filter((item) => kindOfItem(item.type)?.kind === k.kind)
  })).filter((g) => g.items.length > 0)
  const needsLogin = workspaces.status === 'needs-login' || load?.status === 'needs-login'
  const pickedIn = (wsId: string): number =>
    [...picked.values()].filter((s) => s.workspaceId === wsId).length
  const filterKind = filter === 'all' ? undefined : DATA_KINDS.find((k) => k.kind === filter)

  function choose(w: FabricWorkspace): void {
    setSelected(w.id)
    setQuery('')
    rememberWorkspace(project.id, w.id)
  }

  function toggle(item: WorkspaceDataItem): void {
    if (!current) return
    setFocus(item.id)
    onToggle(
      picked.get(item.id) ?? { workspaceId: current.id, workspaceName: current.displayName, item }
    )
  }

  function setUse(source: DataSource, use: DataUse): void {
    const uses = usesOf(source)
    const next = uses.includes(use) ? uses.filter((u) => u !== use) : [...uses, use]
    setFocus(source.item.id)
    // A model is always used for something.
    if (next.length > 0) onUses(source.item.id, next)
  }

  function retryWorkspace(): void {
    if (!selected) return
    requested.current.delete(selected)
    setItems((m) => {
      const next = { ...m }
      delete next[selected]
      return next
    })
  }

  async function reauthAndReload(): Promise<void> {
    if (loginBusyRef.current) return
    loginBusyRef.current = true
    const seq = ++loginSeqRef.current
    setReauthing(true)
    try {
      const login = await window.api.auth.loginRayfin()
      if (seq !== loginSeqRef.current) return
      if (!login.ok) {
        throw new Error(
          authErrorMessage(login.error, translator('dataModel')('connect.errors.signIn'))
        )
      }
      await onSignedIn?.()
      if (seq === loginSeqRef.current) setReloadTick((n) => n + 1)
    } catch (reason) {
      if (seq === loginSeqRef.current) {
        setWorkspaces({
          status: 'error',
          error: authErrorMessage(reason, translator('dataModel')('connect.errors.signIn'))
        })
      }
    } finally {
      if (seq === loginSeqRef.current) {
        loginBusyRef.current = false
        setReauthing(false)
      }
    }
  }

  const wsRow = (w: FabricWorkspace): JSX.Element => {
    const count = pickedIn(w.id)
    return (
      <button
        key={w.id}
        type="button"
        role="option"
        aria-selected={w.id === selected}
        className="cn-option"
        onClick={() => choose(w)}
      >
        <Codicon name="folder" />
        <span className="cn-option-name">{w.displayName}</span>
        <span className="cn-option-end">
          {isApp(w) && <span className="cn-tag">{t('connect.workspaces.thisApp')}</span>}
          {count > 0 && (
            <span className="cn-count" aria-label={t('connect.picked', { count })}>
              {count}
            </span>
          )}
        </span>
      </button>
    )
  }

  const itemRow = (item: WorkspaceDataItem): JSX.Element => {
    const k = kindOfItem(item.type)
    const done = connected.has(item.id.toLowerCase())
    const source = picked.get(item.id)
    const on = Boolean(source) && !done
    const uses = source ? usesOf(source) : []
    return (
      <li
        key={item.id}
        className={`cn-item${on ? ' cn-item--on' : ''}${done ? ' cn-item--done' : ''}${focus === item.id ? ' cn-item--focus' : ''}`}
        onMouseEnter={() => setFocus(item.id)}
      >
        <label className="cn-row" title={item.description}>
          <input
            type="checkbox"
            checked={done || on}
            disabled={done}
            onChange={() => toggle(item)}
            onFocus={() => setFocus(item.id)}
          />
          <Codicon name={k?.icon ?? 'database'} />
          <span className="cn-row-name">{item.name}</span>
          <span className="cn-row-end">
            {done ? (
              <span className="cn-done">{t('connect.data.connected')}</span>
            ) : (
              k && <span>{t(`connect.data.can.${k.kind}`)}</span>
            )}
          </span>
          {item.description && <span className="cn-row-sub">{item.description}</span>}
        </label>
        {source && on && k?.kind === 'semanticmodel' && (
          <div
            className="cn-uses"
            role="group"
            aria-label={t('connect.data.useFor', { name: item.name })}
          >
            <span>{t('connect.data.useForLabel')}</span>
            <button
              type="button"
              className="cn-use"
              aria-pressed={uses.includes('dax')}
              onClick={() => setUse(source, 'dax')}
              onFocus={() => setFocus(item.id)}
            >
              {t('connect.data.useDax')}
            </button>
            <button
              type="button"
              className="cn-use"
              aria-pressed={uses.includes('questions')}
              title={t('connect.data.useQuestionsTitle')}
              onClick={() => setUse(source, 'questions')}
              onFocus={() => setFocus(item.id)}
            >
              {t('connect.data.useQuestions')}
            </button>
          </div>
        )}
      </li>
    )
  }

  const focused = list.find((i) => i.id === focus)

  return (
    <>
      {needsLogin && (
        <div className="share-banner cn-banner">
          <span>{t('connect.signInBanner')}</span>
          <button
            className="btn btn--sm btn--primary"
            disabled={reauthing}
            onClick={() => void reauthAndReload()}
          >
            {reauthing ? t('signIn.signingIn') : t('connect.signInRetry')}
          </button>
        </div>
      )}

      {azureSignedOut && (
        <div
          className={`share-banner cn-banner${azure.error ? ' share-banner--bad' : ''}`}
          role={azure.error ? 'alert' : 'status'}
        >
          <span>
            {azure.signingIn ? t('connect.azureFinish') : (azure.error ?? t('connect.azureWhy'))}
          </span>
          <button
            className="btn btn--sm"
            disabled={azure.signingIn}
            onClick={() => void azure.signIn()}
          >
            {azure.signingIn ? t('signIn.signingIn') : t('signIn.azure')}
          </button>
        </div>
      )}

      <div className="cn-body">
        <div className="cn-pane cn-pane--side">
          {workspaces.status === 'ready' && all.length > SEARCH_FROM && (
            <label className="cn-search">
              <Codicon name="search" />
              <input
                aria-label={t('connect.workspaces.search')}
                placeholder={t('connect.workspaces.search')}
                spellCheck={false}
                value={wsQuery}
                onChange={(e) => setWsQuery(e.target.value)}
              />
            </label>
          )}
          {workspaces.status === 'loading' && (
            <div className="cn-list" aria-busy="true" aria-label={t('connect.workspaces.loading')}>
              <div className="cn-skel" />
              <div className="cn-skel" />
              <div className="cn-skel" />
            </div>
          )}
          {workspaces.status === 'error' && (
            <div className="cn-state cn-state--bad" role="alert">
              <span>{workspaces.error}</span>
              <button className="btn btn--sm" onClick={() => setReloadTick((n) => n + 1)}>
                {t('actions.retry')}
              </button>
            </div>
          )}
          {workspaces.status === 'ready' && all.length === 0 && (
            <div className="cn-state">{t('connect.workspaces.none')}</div>
          )}
          {workspaces.status === 'ready' && all.length > 0 && (
            <div className="cn-list" role="listbox" aria-label={t('connect.workspaces.label')}>
              {shownRecent.length > 0 && (
                <>
                  <div className="cn-heading" aria-hidden="true">
                    {t('connect.workspaces.recent')}
                  </div>
                  {shownRecent.map(wsRow)}
                </>
              )}
              {shownOthers.length > 0 && (
                <>
                  {shownRecent.length > 0 && (
                    <div className="cn-heading" aria-hidden="true">
                      {t('connect.workspaces.all')}
                    </div>
                  )}
                  {shownOthers.map(wsRow)}
                </>
              )}
              {shownRecent.length === 0 && shownOthers.length === 0 && (
                <div className="cn-state">
                  {t('connect.workspaces.noMatch', { query: wsQuery.trim() })}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="cn-pane cn-pane--list">
          {!current && workspaces.status === 'ready' && all.length > 0 && (
            <div className="cn-state cn-state--center">{t('connect.data.choose')}</div>
          )}
          {current && (
            <>
              <div className="cn-kinds" role="group" aria-label={t('connect.data.kinds')}>
                <button
                  type="button"
                  className="cn-kind"
                  aria-pressed={filter === 'all'}
                  onClick={() => setFilter('all')}
                >
                  {t('connect.data.all')}
                  {load?.status === 'ready' ? ` ${list.length}` : ''}
                </button>
                {DATA_KINDS.map((k) => (
                  <button
                    key={k.kind}
                    type="button"
                    className="cn-kind"
                    aria-pressed={filter === k.kind}
                    onClick={() => setFilter(k.kind)}
                  >
                    {k.plural}
                    {load?.status === 'ready' ? ` ${counts[k.kind] ?? 0}` : ''}
                  </button>
                ))}
              </div>
              {load?.status === 'ready' && list.length > SEARCH_FROM && (
                <label className="cn-search">
                  <Codicon name="search" />
                  <input
                    aria-label={t('connect.data.search', { workspace: current.displayName })}
                    placeholder={t('connect.data.search', { workspace: current.displayName })}
                    spellCheck={false}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                </label>
              )}
              {(!load || load.status === 'loading') && (
                <div
                  className="cn-items"
                  aria-busy="true"
                  aria-label={t('connect.data.loading', { workspace: current.displayName })}
                >
                  <div className="cn-skel" />
                  <div className="cn-skel" />
                  <div className="cn-skel" />
                </div>
              )}
              {load?.status === 'error' && (
                <div className="cn-state cn-state--bad" role="alert">
                  <span>{load.error}</span>
                  <button className="btn btn--sm" onClick={retryWorkspace}>
                    {t('actions.retry')}
                  </button>
                </div>
              )}
              {load?.status === 'ready' && list.length === 0 && (
                <div className="cn-state">
                  {t('connect.data.empty', { workspace: current.displayName })}
                </div>
              )}
              {load?.status === 'ready' && list.length > 0 && shown.length === 0 && (
                <div className="cn-state">
                  {q
                    ? t('connect.data.noMatch', { query: query.trim() })
                    : filterKind
                      ? t(`connect.data.noneOf.${filterKind.kind}`, {
                          workspace: current.displayName
                        })
                      : t('connect.data.none', { workspace: current.displayName })}
                </div>
              )}
              {shown.length > 0 && (
                <ul
                  className="cn-items"
                  onKeyDown={onListKeys}
                  aria-label={t('connect.data.label', { workspace: current.displayName })}
                >
                  {filter === 'all' && groups.length > 1
                    ? groups.flatMap((g) => [
                        <li key={`h-${g.kind.kind}`} className="cn-heading" aria-hidden="true">
                          {g.kind.plural}
                        </li>,
                        ...g.items.map(itemRow)
                      ])
                    : shown.map(itemRow)}
                </ul>
              )}
              {focused && <ItemDetail item={focused} source={picked.get(focused.id)} />}
            </>
          )}
        </div>
      </div>
    </>
  )
}

/** What Copilot adds for the focused item, and who it runs as. */
function ItemDetail({
  item,
  source
}: {
  item: WorkspaceDataItem
  source?: DataSource
}): JSX.Element | null {
  const { t } = useTranslation('dataModel')
  const k = kindOfItem(item.type)
  if (!k) return null
  let adds: string
  let runs: string
  if (k.kind === 'dataagent') {
    adds = t('connect.data.adds.function')
    runs = t('connect.data.runsAs.agent')
  } else if (k.kind === 'semanticmodel') {
    const uses = source ? usesOf(source) : ['dax']
    adds =
      uses.includes('questions') && !uses.includes('dax')
        ? t('connect.data.adds.fabricIq')
        : uses.includes('questions')
          ? t('connect.data.adds.both')
          : t('connect.data.adds.connector')
    runs = t('connect.data.runsAs.user')
  } else {
    adds = t('connect.data.adds.connector')
    runs = t('connect.data.runsAs.app')
  }
  return (
    <p className="cn-detail" aria-live="polite">
      <Codicon name="info" />
      <span>
        {adds} {runs}
      </span>
    </p>
  )
}
