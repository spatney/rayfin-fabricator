import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type ReactNode
} from 'react'
import type {
  FoundryAccess,
  FoundryDeployment,
  FoundryResource,
  FoundryResourcesResult,
  StudioProject
} from '@shared/ipc'
import { authErrorMessage } from '../../authErrors'
import { useAzureSignIn } from '../../azureAuth'
import { translator, useTranslation } from '../../i18n'
import {
  MODEL_USES,
  isAzureOpenAi,
  logoModel,
  modelKey,
  modelUse,
  modelsInUse,
  usedByApp,
  type ModelAuth,
  type ModelSource,
  type ModelUse,
  type ModelsInUse
} from '../../foundryModels'
import { parseRayfinConfig } from '../../model/architecture'
import { readFunctionSources, readProjectText, readProjectTree } from '../../model/functionSources'
import { Codicon } from '../icons'
import { ModelLogo } from '../models/ModelLogo'
import ModelDetails, { type AccessLoad } from './ModelDetails'
import { onListKeys } from './listKeys'

type Load<T> =
  { status: 'loading' } | { status: 'error'; error: string } | { status: 'ready'; value: T }

interface Row {
  resource: FoundryResource
  deployment: FoundryDeployment
  use: ModelUse
}

/** Lists longer than this get a search box. */
const SEARCH_FROM = 8
const FOUNDRY_URL = 'https://ai.azure.com/'
/** The scope that shows the models on every resource of yours. */
const YOURS = 'yours'
/** The catalog's groups, in order. */
const GROUPS: readonly ModelUse[] = [...MODEL_USES, 'other']

const byName = (a: string, b: string): number =>
  a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true })

interface Props {
  project: StudioProject
  picked: ReadonlyMap<string, ModelSource>
  /** Pick a model (with how its function calls it), or drop it. */
  onToggle: (model: ModelSource) => void
  /** A picked model's way of calling it changed. */
  onAuth: (key: string, auth: ModelAuth) => void
  /** Open on this model (`modelKey`), as when its chip was selected. */
  focus?: string
  onSignedIn?: () => Promise<void> | void
  onOpenAccounts?: () => void
}

/**
 * Add data and AI's AI models tab: a catalog of the models deployed on the
 * Microsoft Foundry (and Azure OpenAI) resources the Azure CLI's account can
 * see, grouped by what they do, with the selected model's details beside it:
 * whether you can call it, a test prompt, how the app will call it, and where
 * it's deployed. A picker above the catalog narrows it to one resource, or
 * opens resources that aren't yours.
 */
export default function ModelsTab({
  project,
  picked,
  onToggle,
  onAuth,
  focus: initialFocus,
  onSignedIn,
  onOpenAccounts
}: Props): JSX.Element {
  const { t } = useTranslation('dataModel')
  const [list, setList] = useState<Load<FoundryResourcesResult>>({ status: 'loading' })
  const [selected, setSelected] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<ModelUse | 'all'>('all')
  const [deployments, setDeployments] = useState<Record<string, Load<FoundryDeployment[]>>>({})
  const [access, setAccess] = useState<Record<string, AccessLoad>>({})
  /** How the app should call each model, as chosen in its details, by model key. */
  const [authChoice, setAuthChoice] = useState<Record<string, ModelAuth>>({})
  const [focus, setFocus] = useState<string | null>(initialFocus ?? null)
  const [inUse, setInUse] = useState<ModelsInUse | null>(null)
  const [fabricTenant, setFabricTenant] = useState<string | null>(null)
  const [reload, setReload] = useState<{ tick: number; refresh: boolean }>({
    tick: 0,
    refresh: false
  })
  const requested = useRef(new Set<string>())
  const azure = useAzureSignIn(async () => {
    await onSignedIn?.()
    setReload((r) => ({ tick: r.tick + 1, refresh: true }))
  })

  // The resources the Azure CLI's account can see.
  useEffect(() => {
    let alive = true
    setList({ status: 'loading' })
    window.api.foundry.resources(reload.refresh).then(
      (value) => {
        if (alive) setList({ status: 'ready', value })
      },
      (reason) => {
        if (alive) {
          setList({
            status: 'error',
            error: authErrorMessage(reason, translator('dataModel')('connect.models.error'))
          })
        }
      }
    )
    return () => {
      alive = false
    }
  }, [reload])

  // What the app's functions already call, and the tenant the app publishes to.
  useEffect(() => {
    let alive = true
    void (async () => {
      const yml = await readProjectText(project.id, 'rayfin/rayfin.yml')
      const config = yml ? parseRayfinConfig(yml) : null
      const tree = await readProjectTree(project.id)
      const sources = await readFunctionSources(
        project.id,
        tree,
        config?.functions.path || 'rayfin/functions'
      )
      if (alive) setInUse(modelsInUse(sources))
    })()
    window.api.accounts.fabric().then(
      (res) => {
        if (alive) setFabricTenant(res.accounts.find((a) => a.active)?.tenant ?? null)
      },
      () => {}
    )
    return () => {
      alive = false
    }
  }, [project.id])

  const result = list.status === 'ready' ? list.value : null
  const resources = useMemo(() => result?.resources ?? [], [result])
  const yours = useMemo(() => resources.filter((r) => r.yours), [resources])
  const others = useMemo(() => resources.filter((r) => !r.yours), [resources])
  const byId = useMemo(() => new Map(resources.map((r) => [r.id.toLowerCase(), r])), [resources])

  // Start on the focused model's resources, then those the app calls, else
  // all of yours (or your one resource), else the first you can see.
  useEffect(() => {
    if (!result?.ok || selected) return
    const scopeOf = (r?: FoundryResource): string | undefined =>
      r ? (r.yours && yours.length > 1 ? YOURS : r.id) : undefined
    const focusedOn = initialFocus
      ? resources.find((r) => initialFocus.startsWith(`${r.id.toLowerCase()}/`))
      : undefined
    const first =
      scopeOf(focusedOn) ??
      scopeOf(resources.find((r) => usedByApp(inUse, r))) ??
      (yours.length > 1 ? YOURS : (yours[0]?.id ?? resources[0]?.id))
    if (first) setSelected(first)
  }, [result, resources, yours, inUse, selected, initialFocus])

  const loadDeployments = useCallback((resourceId: string, refresh = false): void => {
    const key = resourceId.toLowerCase()
    if (!refresh && requested.current.has(key)) return
    requested.current.add(key)
    setDeployments((m) => ({ ...m, [key]: { status: 'loading' } }))
    window.api.foundry.deployments(resourceId, refresh).then(
      (res) =>
        setDeployments((m) => ({
          ...m,
          [key]: res.ok
            ? { status: 'ready', value: res.deployments }
            : { status: 'error', error: res.error ?? '' }
        })),
      (reason) =>
        setDeployments((m) => ({ ...m, [key]: { status: 'error', error: String(reason) } }))
    )
  }, [])

  const shownResources = useMemo(
    () =>
      selected === YOURS
        ? yours
        : selected
          ? [byId.get(selected.toLowerCase())].filter((r): r is FoundryResource => Boolean(r))
          : [],
    [selected, yours, byId]
  )
  useEffect(() => {
    for (const r of shownResources) loadDeployments(r.id)
  }, [shownResources, loadDeployments])

  const checkAccess = useCallback((resourceId: string): void => {
    const key = resourceId.toLowerCase()
    setAccess((m) => ({ ...m, [key]: { status: 'loading' } }))
    window.api.foundry.access(resourceId).then(
      (res: FoundryAccess) =>
        setAccess((m) => ({
          ...m,
          [key]: res.ok
            ? { status: 'ready', value: res }
            : { status: 'error', error: res.error ?? '', needsLogin: res.needsLogin }
        })),
      (reason) =>
        setAccess((m) => ({
          ...m,
          [key]: { status: 'error', error: String(reason), needsLogin: false }
        }))
    )
  }, [])

  // The catalog: the shown resources' models, filtered, the app's first, then by name.
  const many = shownResources.length > 1
  const rows: Row[] = shownResources.flatMap((resource) => {
    const load = deployments[resource.id.toLowerCase()]
    const all = load?.status === 'ready' ? load.value : []
    return all.map((deployment) => ({ resource, deployment, use: modelUse(deployment) }))
  })
  const counts: Partial<Record<ModelUse, number>> = {}
  for (const r of rows) counts[r.use] = (counts[r.use] ?? 0) + 1
  const q = query.trim().toLowerCase()
  const inApp = (r: Row): boolean => usedByApp(inUse, r.resource, r.deployment.name)
  const shownRows = rows
    .filter(
      (r) =>
        (filter === 'all' || r.use === filter) &&
        (!q ||
          r.deployment.name.toLowerCase().includes(q) ||
          r.deployment.model.toLowerCase().includes(q) ||
          (many && r.resource.name.toLowerCase().includes(q)))
    )
    .sort(
      (a, b) =>
        Number(inApp(b)) - Number(inApp(a)) ||
        byName(a.deployment.name, b.deployment.name) ||
        byName(a.resource.name, b.resource.name)
    )
  const groups = GROUPS.map((use) => ({
    use,
    rows: shownRows.filter((r) => r.use === use)
  })).filter((g) => g.rows.length > 0)
  const ordered = groups.flatMap((g) => g.rows)
  const loading = shownResources.some((r) => {
    const load = deployments[r.id.toLowerCase()]
    return !load || load.status === 'loading'
  })
  const failed = shownResources.flatMap((r) => {
    const load = deployments[r.id.toLowerCase()]
    return load?.status === 'error' ? [{ resource: r, error: load.error }] : []
  })

  const focused = rows.find((r) => modelKey(r.resource.id, r.deployment.name) === focus)
  // Check access for the selected model's resource, once.
  useEffect(() => {
    if (focused && !access[focused.resource.id.toLowerCase()]) checkAccess(focused.resource.id)
  }, [focused, access, checkAccess])
  // Select the first model when none is.
  useEffect(() => {
    if (!focused && ordered.length > 0 && !loading) {
      setFocus(modelKey(ordered[0].resource.id, ordered[0].deployment.name))
    }
  }, [focused, ordered, loading])

  const tenantMismatch = Boolean(
    fabricTenant && result?.tenant && fabricTenant.toLowerCase() !== result.tenant.toLowerCase()
  )

  const authOf = (key: string): ModelAuth => picked.get(key)?.auth ?? authChoice[key] ?? 'entra'

  function toggle(resource: FoundryResource, deployment: FoundryDeployment): void {
    const key = modelKey(resource.id, deployment.name)
    setFocus(key)
    onToggle(picked.get(key) ?? { resource, deployment, auth: authOf(key) })
  }

  function chooseAuth(key: string, auth: ModelAuth): void {
    setAuthChoice((m) => ({ ...m, [key]: auth }))
    if (picked.has(key)) onAuth(key, auth)
  }

  function refreshAll(): void {
    requested.current.clear()
    setDeployments({})
    setAccess({})
    setReload((r) => ({ tick: r.tick + 1, refresh: true }))
  }

  // ── Before there's a catalog ──────────────────────────────────────────
  if (list.status === 'loading') {
    return (
      <div className="cn-body cn-body--models">
        <div
          className="cn-pane cn-pane--catalog"
          aria-busy="true"
          aria-label={t('connect.models.loading')}
        >
          <div className="cn-tools">
            <div className="cn-skel cn-skel--tool" />
          </div>
          <div className="cn-state">
            <span className="btn-spin" aria-hidden="true" /> {t('connect.models.loading')}
          </div>
          <div className="cn-skel" />
          <div className="cn-skel" />
          <div className="cn-skel" />
        </div>
        <div className="cn-pane cn-pane--details" />
      </div>
    )
  }
  if (list.status === 'error' || !result?.ok) {
    const missing = result ? !result.azInstalled : false
    const signIn = Boolean(result?.needsLogin)
    return (
      <Empty
        icon={signIn || missing ? 'azure' : 'warning'}
        alert={!signIn && !missing}
        text={
          missing
            ? t('connect.models.azMissing')
            : signIn
              ? azure.signingIn
                ? t('connect.azureFinish')
                : (azure.error ?? t('connect.models.signIn'))
              : list.status === 'error'
                ? list.error
                : (result?.error ?? t('connect.models.error'))
        }
      >
        {signIn ? (
          <button
            className="btn btn--sm btn--primary"
            disabled={azure.signingIn}
            onClick={() => void azure.signIn()}
          >
            {azure.signingIn ? t('signIn.signingIn') : t('signIn.azure')}
          </button>
        ) : missing ? (
          <>
            <button
              className="btn btn--sm btn--primary"
              onClick={() => void window.api.openExternal('https://aka.ms/installazurecli')}
            >
              {t('connect.models.installAz')}
            </button>
            <button className="btn btn--sm btn--ghost" onClick={refreshAll}>
              {t('actions.refresh')}
            </button>
          </>
        ) : (
          <button className="btn btn--sm" onClick={refreshAll}>
            {t('actions.retry')}
          </button>
        )}
      </Empty>
    )
  }
  if (resources.length === 0) {
    return (
      <Empty
        icon="sparkle"
        text={
          result.user
            ? t('connect.models.none', { user: result.user })
            : t('connect.models.noneAccount')
        }
      >
        <button
          className="btn btn--sm btn--primary"
          onClick={() => void window.api.openExternal(FOUNDRY_URL)}
        >
          {t('connect.models.openFoundry')}
        </button>
        {onOpenAccounts && (
          <button className="btn btn--sm btn--ghost" onClick={onOpenAccounts}>
            {t('connect.models.switchAccount')}
          </button>
        )}
        <button className="btn btn--sm btn--ghost" onClick={refreshAll}>
          {t('actions.refresh')}
        </button>
      </Empty>
    )
  }

  const scopeName =
    selected === YOURS
      ? t('connect.models.allYours')
      : (byId.get(selected?.toLowerCase() ?? '')?.name ?? '')

  const row = ({ resource, deployment }: Row): JSX.Element => {
    const key = modelKey(resource.id, deployment.name)
    const pick = picked.get(key)
    const notReady = deployment.state && deployment.state !== 'Succeeded'
    const sub = [
      deployment.model !== deployment.name ? deployment.model : null,
      many ? resource.name : null,
      notReady ? deployment.state : null
    ].filter(Boolean)
    return (
      <li
        key={key}
        className={`cn-item${pick ? ' cn-item--on' : ''}${focus === key ? ' cn-item--focus' : ''}`}
        onClick={() => setFocus(key)}
      >
        <label className="cn-row">
          <input
            type="checkbox"
            checked={Boolean(pick)}
            onChange={() => toggle(resource, deployment)}
            onFocus={() => setFocus(key)}
          />
          <ModelLogo model={logoModel(deployment)} />
          <span className="cn-row-name">{deployment.name}</span>
          <span className="cn-row-end">
            {usedByApp(inUse, resource, deployment.name) && (
              <span className="cn-tag cn-tag--app">{t('connect.models.inApp')}</span>
            )}
            {pick?.auth === 'key' && (
              <span className="cn-badge">{t('connect.models.keyBadge')}</span>
            )}
          </span>
          {sub.length > 0 && <span className="cn-row-sub">{sub.join(' · ')}</span>}
        </label>
      </li>
    )
  }

  return (
    <div className="cn-body cn-body--models">
      <div className="cn-pane cn-pane--catalog">
        <div className="cn-tools">
          <ScopePicker
            yours={yours}
            others={others}
            selected={selected}
            inUse={inUse}
            onSelect={(id) => {
              setSelected(id)
              setQuery('')
            }}
          />
          {rows.length > SEARCH_FROM && (
            <label className="cn-search cn-search--grow">
              <Codicon name="search" />
              <input
                aria-label={t('connect.models.searchModels')}
                placeholder={t('connect.models.searchModels')}
                spellCheck={false}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
          )}
        </div>

        {rows.length > 0 && (
          <div className="cn-kinds" role="group" aria-label={t('connect.models.uses')}>
            <button
              type="button"
              className="cn-kind"
              aria-pressed={filter === 'all'}
              onClick={() => setFilter('all')}
            >
              {t('connect.models.use.all')} {rows.length}
            </button>
            {GROUPS.filter((u) => (counts[u] ?? 0) > 0 || filter === u).map((u) => (
              <button
                key={u}
                type="button"
                className="cn-kind"
                aria-pressed={filter === u}
                onClick={() => setFilter(u)}
              >
                {t(`connect.models.use.${u}`)} {counts[u] ?? 0}
              </button>
            ))}
          </div>
        )}

        {failed.map((f) => (
          <div key={f.resource.id} className="cn-state cn-state--bad" role="alert">
            <span>
              {t('connect.models.deploymentsError', { resource: f.resource.name, error: f.error })}
            </span>
            <button className="btn btn--sm" onClick={() => loadDeployments(f.resource.id, true)}>
              {t('actions.retry')}
            </button>
          </div>
        ))}
        {!selected && <div className="cn-state cn-state--center">{t('connect.models.choose')}</div>}
        {loading && rows.length === 0 && (
          <div className="cn-items" aria-busy="true" aria-label={t('connect.models.modelsLoading')}>
            <div className="cn-skel" />
            <div className="cn-skel" />
            <div className="cn-skel" />
          </div>
        )}
        {selected && !loading && rows.length === 0 && failed.length === 0 && (
          <div className="cn-state">
            {selected === YOURS
              ? t('connect.models.deploymentsNoneYours')
              : t('connect.models.deploymentsNone', { resource: scopeName })}
          </div>
        )}
        {rows.length > 0 && shownRows.length === 0 && (
          <div className="cn-state">
            {q
              ? t('connect.models.noModelMatch', { query: query.trim() })
              : t(`connect.models.noneOfUse.${filter}`)}
          </div>
        )}
        {shownRows.length > 0 && (
          <ul
            className="cn-items"
            onKeyDown={onListKeys}
            aria-label={
              selected === YOURS
                ? t('connect.models.labelYours')
                : t('connect.models.label', { resource: scopeName })
            }
          >
            {filter === 'all' && groups.length > 1
              ? groups.flatMap((g) => [
                  <li key={`h-${g.use}`} className="cn-heading" aria-hidden="true">
                    {t(`connect.models.use.${g.use}`)}
                  </li>,
                  ...g.rows.map(row)
                ])
              : ordered.map(row)}
          </ul>
        )}
        {loading && rows.length > 0 && (
          <div className="cn-state cn-state--more" role="status">
            <span className="btn-spin" aria-hidden="true" /> {t('connect.models.loadingMore')}
          </div>
        )}

        <div className="cn-account">
          <Codicon name="azure" />
          <span title={result.user}>{result.user}</span>
          {onOpenAccounts && (
            <button
              type="button"
              className="cn-icon-btn"
              onClick={onOpenAccounts}
              title={t('connect.models.switchAccount')}
              aria-label={t('connect.models.switchAccount')}
            >
              <Codicon name="arrow-swap" />
            </button>
          )}
          <button
            type="button"
            className="cn-icon-btn"
            onClick={refreshAll}
            title={t('connect.models.refreshAll')}
            aria-label={t('connect.models.refreshAll')}
          >
            <Codicon name="refresh" />
          </button>
        </div>
      </div>

      <div
        className="cn-pane cn-pane--details"
        role="region"
        aria-label={t('connect.models.details.label')}
      >
        {focused ? (
          <ModelDetails
            key={modelKey(focused.resource.id, focused.deployment.name)}
            resource={focused.resource}
            deployment={focused.deployment}
            picked={Boolean(picked.get(modelKey(focused.resource.id, focused.deployment.name)))}
            auth={authOf(modelKey(focused.resource.id, focused.deployment.name))}
            access={access[focused.resource.id.toLowerCase()]}
            user={result.user}
            tenantMismatch={tenantMismatch}
            team={Boolean(project.team)}
            onToggle={() => toggle(focused.resource, focused.deployment)}
            onAuth={(auth) =>
              chooseAuth(modelKey(focused.resource.id, focused.deployment.name), auth)
            }
            onRecheck={() => checkAccess(focused.resource.id)}
            onOpenAccounts={onOpenAccounts}
          />
        ) : (
          <div className="cn-state cn-state--center">{t('connect.models.details.empty')}</div>
        )}
      </div>
    </div>
  )
}

/**
 * Which resources' models the catalog shows: all of yours, or one resource,
 * yours or another you can see. A button that opens a searchable list.
 */
function ScopePicker({
  yours,
  others,
  selected,
  inUse,
  onSelect
}: {
  yours: readonly FoundryResource[]
  others: readonly FoundryResource[]
  selected: string | null
  inUse: ModelsInUse | null
  onSelect: (id: string) => void
}): JSX.Element {
  const { t } = useTranslation('dataModel')
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popRef = useRef<HTMLDivElement>(null)
  const current = selected === YOURS ? null : [...yours, ...others].find((r) => r.id === selected)

  // A click outside closes it.
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Node
      if (!popRef.current?.contains(target) && !triggerRef.current?.contains(target)) {
        setOpen(false)
        setQuery('')
      }
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  // On opening, focus the search box, else the chosen resource.
  useEffect(() => {
    if (!open) return
    const pop = popRef.current
    ;(
      pop?.querySelector<HTMLElement>('input') ??
      pop?.querySelector<HTMLElement>('[aria-selected="true"]') ??
      pop?.querySelector<HTMLElement>('[role="option"]')
    )?.focus()
  }, [open])

  function close(): void {
    setOpen(false)
    setQuery('')
    triggerRef.current?.focus()
  }

  function choose(id: string): void {
    onSelect(id)
    close()
  }

  function onKey(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === 'Escape') {
      // Close the list, not the dialog.
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    }
    if (event.key === 'Tab') {
      setOpen(false)
      setQuery('')
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    // Home and End move the caret in the search box.
    if ((event.key === 'Home' || event.key === 'End') && event.target instanceof HTMLInputElement)
      return
    const options = [...(popRef.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])]
    if (options.length === 0) return
    event.preventDefault()
    const at = options.indexOf(document.activeElement as HTMLElement)
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? options.length - 1
          : event.key === 'ArrowDown'
            ? Math.min(at + 1, options.length - 1)
            : at - 1
    if (next < 0) popRef.current?.querySelector<HTMLElement>('input')?.focus()
    else options[next].focus()
  }

  const q = query.trim().toLowerCase()
  const matches = (r: FoundryResource): boolean =>
    !q || r.name.toLowerCase().includes(q) || r.location.toLowerCase().includes(q)
  const shownYours = yours.filter(matches)
  const shownOthers = others.filter(matches)

  const option = (r: FoundryResource): JSX.Element => (
    <button
      key={r.id}
      type="button"
      role="option"
      aria-selected={selected === r.id}
      className="cn-option"
      title={`${r.name} · ${r.resourceGroup} · ${r.location}`}
      onClick={() => choose(r.id)}
    >
      <Codicon name="azure" />
      <span className="cn-option-name">{r.name}</span>
      <span className="cn-option-end">
        {usedByApp(inUse, r) && (
          <span className="cn-tag cn-tag--app">{t('connect.models.inApp')}</span>
        )}
      </span>
      <span className="cn-option-sub">
        {isAzureOpenAi(r) ? t('connect.models.kind.openai') : t('connect.models.kind.foundry')}
        {r.location ? ` · ${r.location}` : ''}
      </span>
    </button>
  )

  return (
    <div className="cn-scope-wrap">
      <button
        ref={triggerRef}
        type="button"
        className="cn-scope"
        aria-haspopup="listbox"
        aria-expanded={open}
        title={t('connect.models.scope')}
        onClick={() => {
          setOpen((o) => !o)
          setQuery('')
        }}
      >
        <Codicon name={selected === YOURS ? 'layers' : 'azure'} />
        <span className="cn-scope-name">
          {selected === YOURS
            ? t('connect.models.allYours')
            : (current?.name ?? t('connect.models.resources'))}
        </span>
        {selected === YOURS && <span className="cn-count">{yours.length}</span>}
        <Codicon name="chevron-down" className="cn-scope-caret" />
      </button>
      {open && (
        <div ref={popRef} className="cn-pop" onKeyDown={onKey}>
          {yours.length + others.length > SEARCH_FROM && (
            <label className="cn-search">
              <Codicon name="search" />
              <input
                aria-label={t('connect.models.search')}
                placeholder={t('connect.models.search')}
                spellCheck={false}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
          )}
          <div className="cn-list" role="listbox" aria-label={t('connect.models.resources')}>
            {shownYours.length > 0 && (
              <>
                <div className="cn-heading" aria-hidden="true">
                  {t('connect.models.yours')}
                </div>
                {!q && yours.length > 1 && (
                  <button
                    type="button"
                    role="option"
                    aria-selected={selected === YOURS}
                    className="cn-option"
                    onClick={() => choose(YOURS)}
                  >
                    <Codicon name="layers" />
                    <span className="cn-option-name">{t('connect.models.allYours')}</span>
                    <span className="cn-option-end" />
                    <span className="cn-option-sub">
                      {t('connect.models.resourceCount', { count: yours.length })}
                    </span>
                  </button>
                )}
                {shownYours.map(option)}
              </>
            )}
            {shownOthers.length > 0 && (
              <>
                <div className="cn-heading" aria-hidden="true">
                  {shownYours.length > 0 ? t('connect.models.others') : t('connect.models.all')}
                </div>
                {shownOthers.map(option)}
              </>
            )}
            {shownYours.length === 0 && shownOthers.length === 0 && (
              <div className="cn-state">{t('connect.models.noMatch', { query: query.trim() })}</div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

/** The tab when there's no catalog to show: why, and what to do. */
function Empty({
  icon,
  text,
  alert = false,
  children
}: {
  icon: string
  text: string
  alert?: boolean
  children?: ReactNode
}): JSX.Element {
  return (
    <div className="cn-body cn-body--single">
      <div className="cn-empty" role={alert ? 'alert' : undefined}>
        <Codicon name={icon} className="cn-empty-ico" />
        <p>{text}</p>
        {children && <div className="cn-empty-actions">{children}</div>}
      </div>
    </div>
  )
}
