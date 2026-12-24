import { createContext, useEffect, useId, useRef, useState, type JSX } from 'react'
import type { FabricWorkspace, FabricWorkspacesResult, UnsupportedWorkspace } from '@shared/ipc'
import type {
  PipelineCatalog,
  PublishPipeline,
  PublishTarget,
  SavedPipeline
} from '@shared/pipelines'
import { refusalFor } from '../../fabric'
import { formatList, useTranslation } from '../../i18n'
import { useModalFocus } from '../../modalFocus'
import { authErrorMessage } from '../../authErrors'
import { reasonFor, refusalText, skuText, skuTitle } from '../DeploymentCreateForm'
import { Codicon } from '../icons'
import { assignedStep, failure, route } from './model'

export interface WorkspaceOptions {
  onSignedIn?: () => void | Promise<void>
  recent?: readonly string[]
  refused?: readonly UnsupportedWorkspace[]
}

export interface AddDestination {
  targets: PublishTarget[]
  stage?: { plan: PublishPipeline; index: number }
  add: (target: PublishTarget) => void
}

export const ChooseWorkspace = createContext<((request: AddDestination) => void) | null>(null)

type Choice = { id: string; name: string }

export function WorkspacePicker({
  projectId,
  request,
  catalog,
  saved,
  close,
  recent = [],
  refused = [],
  onSignedIn
}: WorkspaceOptions & {
  projectId: string
  request: AddDestination
  catalog: PipelineCatalog
  saved: SavedPipeline[]
  close: () => void
}): JSX.Element {
  const { t } = useTranslation('pipelines')
  const { t: publish } = useTranslation('publish')
  const dialog = useModalFocus()
  const id = useId()
  const search = useRef<HTMLInputElement>(null)
  const [result, setResult] = useState<FabricWorkspacesResult>()
  const [query, setQuery] = useState('')
  const [workspace, setWorkspace] = useState<FabricWorkspace>()
  const [apps, setApps] = useState<Choice[]>()
  const [replace, setReplace] = useState(false)
  const [item, setItem] = useState('')
  const [name, setName] = useState(catalog.itemName ?? '')
  const [error, setError] = useState('')
  const [signingIn, setSigningIn] = useState(false)
  const [reload, setReload] = useState(0)
  const selected = apps?.find((app) => app.id === item)
  const conflict = apps?.some((app) => app.name.trim().toLowerCase() === name.trim().toLowerCase())
  const ready =
    workspace &&
    apps &&
    !error &&
    (replace ? selected : name.trim() && name.trim().length <= 128 && !conflict)

  useEffect(() => {
    let live = true
    setError('')
    setResult(undefined)
    void window.api.pipelines.workspaces(projectId).then(
      (list) => {
        if (live) setResult(list)
      },
      (reason) => {
        if (live) setError(failure(reason))
      }
    )
    return () => {
      live = false
    }
  }, [projectId, reload])

  // Keep the workspace list and the search term when returning from an app choice.
  const [retryApps, setRetryApps] = useState(0)
  useEffect(() => {
    if (!workspace) return
    let live = true
    setError('')
    void window.api.pipelines.workspaceApps(projectId, workspace.id).then(
      (choices) => {
        if (live) setApps(choices)
      },
      (reason) => {
        if (live) setError(failure(reason))
      }
    )
    return () => {
      live = false
    }
  }, [projectId, workspace, retryApps])

  async function signIn(): Promise<void> {
    setError('')
    setSigningIn(true)
    try {
      const login = await window.api.auth.loginRayfin()
      if (!login.ok) {
        setError(authErrorMessage(login.error, publish('signIn.incomplete')))
        return
      }
      await onSignedIn?.()
      setReload((n) => n + 1)
    } catch (reason) {
      setError(authErrorMessage(reason, publish('signIn.failed')))
    } finally {
      setSigningIn(false)
    }
  }

  function back(): void {
    setWorkspace(undefined)
    setApps(undefined)
    setReplace(false)
    setItem('')
    setName(catalog.itemName ?? '')
    setError('')
  }
  function add(): void {
    if (!ready || !workspace) return
    const label = workspace.displayName
    if (replace && selected) {
      request.add({
        workspaceId: workspace.id,
        itemId: selected.id,
        firstPublish: { workspace: label, name: selected.name }
      })
    } else if (!replace) {
      request.add({
        workspaceId: workspace.id,
        firstPublish: { workspace: label, name: name.trim(), createId: crypto.randomUUID() }
      })
    }
    close()
  }
  const available = result?.workspaces ?? []
  const unsupported = result?.proWorkspaces?.unsupported ?? []
  const q = query.trim().toLowerCase()
  const recentIds = new Set(recent.map((value) => value.toLowerCase()))
  const rows = available
    .filter((ws) =>
      [ws.displayName, ws.id, ws.region, ws.sku, ws.capacityName].some((part) =>
        part?.toLowerCase().includes(q)
      )
    )
    .map((ws) => {
      const known = [...catalog.targets, ...request.targets].some(
        (a) => a.workspaceId.toLowerCase() === ws.id.toLowerCase()
      )
      const app = { workspaceId: ws.id }
      const required = route(catalog, saved, app)
      const assigned = request.stage
        ? assignedStep(request.stage.plan, request.stage.index, app)
        : -1
      const pro = result?.proWorkspaces
      const reason = required
        ? t('via', { name: required.plan.name })
        : assigned >= 0
          ? t('step', { number: assigned + 1 })
          : known
            ? t('space.listed')
            : !ws.eligible
              ? reasonFor(ws, pro)
              : ''
      const restricted = ws.capacityKind === 'pro' && !!unsupported.length
      const recent =
        recentIds.has(ws.id.toLowerCase()) || recentIds.has(ws.displayName.toLowerCase())
      return { ws, reason, restricted, recent }
    })
    .sort(
      (a, b) =>
        Number(!!a.reason || a.restricted) - Number(!!b.reason || b.restricted) ||
        Number(b.recent) - Number(a.recent)
    )
  const warning = workspace && refusalFor(workspace, refused)
  const loading = workspace ? !apps : !result
  const problem =
    error ||
    (!workspace &&
      result &&
      !result.ok &&
      !result.needsLogin &&
      (result.error || publish('create.loadFailed')))
  return (
    <div className="modal-backdrop pipe-workspace-backdrop" onClick={close}>
      <div
        className="modal pipe-workspace"
        role="dialog"
        aria-modal="true"
        aria-labelledby={id}
        ref={dialog}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation()
            if (workspace) back()
            else close()
          }
        }}
      >
        <div className="modal-header">
          <h2 id={id}>{t('space.title')}</h2>
          <button className="icon-btn" aria-label={t('actions.close')} onClick={close}>
            <Codicon name="close" />
          </button>
        </div>
        <div className="modal-body">
          {workspace && (
            <div className="pipe-workspace-selected">
              <Codicon name="organization" />
              <div>
                <strong>{workspace.displayName}</strong>
                <small>{workspace.id}</small>
              </div>
              <span className="ws-sku" title={skuTitle(workspace)}>
                {skuText(workspace)}
              </span>
            </div>
          )}
          {!workspace && result?.needsLogin ? (
            <div className="ws-empty">
              <p className="ws-empty-sub">{publish('create.signInPrompt')}</p>
              <button className="btn btn--sm" disabled={signingIn} onClick={() => void signIn()}>
                {signingIn ? publish('signIn.busy') : publish('signIn.fabric')}
              </button>
            </div>
          ) : loading && !problem ? (
            <div className="ws-loading" role="status">
              <span className="ws-spinner" aria-hidden="true" />
              {workspace
                ? publish('create.checking', { workspace: workspace.displayName })
                : publish('create.loading')}
            </div>
          ) : !workspace && result?.ok ? (
            <>
              <div className="pipe-head">
                <div className="ws-search">
                  <span className="ws-search-icon">
                    <Codicon name="search" />
                  </span>
                  <input
                    ref={search}
                    className="ws-input ws-search-input"
                    autoFocus
                    spellCheck={false}
                    aria-label={t('actions.search')}
                    placeholder={publish('create.search', { total: available.length })}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                  {query && (
                    <button
                      className="ws-search-clear"
                      aria-label={publish('create.clearSearch')}
                      onClick={() => {
                        setQuery('')
                        search.current?.focus()
                      }}
                    >
                      <Codicon name="close" />
                    </button>
                  )}
                </div>
                <button
                  className="ws-refresh"
                  aria-label={publish('create.refresh')}
                  title={publish('create.refresh')}
                  onClick={() => setReload((n) => n + 1)}
                >
                  <Codicon name="refresh" />
                </button>
              </div>
              <div className="ws-list" role="group" aria-label={publish('create.workspace')}>
                {rows.map(({ ws, reason, restricted }) => (
                  <button
                    className="ws-item"
                    key={ws.id}
                    title={`${ws.displayName} · ${ws.id}`}
                    disabled={!!reason || restricted}
                    onClick={() => setWorkspace(ws)}
                  >
                    <span className="ws-item-main">
                      <span className="ws-item-name">{ws.displayName}</span>
                      <span className="ws-item-sub">
                        {reason ||
                          (restricted
                            ? `${publish('create.proUnsupported')} ${formatList(unsupported.map((key) => publish(`create.proFeature.${key}`)))}`
                            : ws.region)}
                      </span>
                    </span>
                    <span className="ws-sku" title={skuTitle(ws)}>
                      {skuText(ws)}
                    </span>
                    <Codicon name={reason || restricted ? 'lock' : 'chevron-right'} />
                  </button>
                ))}
                {!rows.length && (
                  <p className="ws-empty-sub">
                    {q ? publish('create.noMatch', { query }) : publish('create.noWorkspaces.body')}
                  </p>
                )}
              </div>
            </>
          ) : (
            workspace &&
            apps && (
              <>
                {!!apps.length && (
                  <div className="seg seg--toolbar" role="group" aria-label={publish('create.app')}>
                    {[false, true].map((existing) => (
                      <button
                        key={String(existing)}
                        className={`seg-btn${existing === replace ? ' seg-btn--on' : ''}`}
                        aria-pressed={existing === replace}
                        onClick={() => setReplace(existing)}
                      >
                        {t(existing ? 'space.replace' : 'space.create')}
                      </button>
                    ))}
                  </div>
                )}
                {replace ? (
                  <label className="dep-field">
                    <span className="dep-field-label">{t('space.existing')}</span>
                    <select
                      autoFocus
                      className="ws-input"
                      value={item}
                      onChange={(e) => setItem(e.target.value)}
                    >
                      <option value="">{t('space.pickApp')}</option>
                      {apps.map((app) => (
                        <option key={app.id} value={app.id}>
                          {app.name}
                          {apps.some((other) => app !== other && app.name === other.name) &&
                            ` · ${app.id}`}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <label className="dep-field">
                    <span className="dep-field-label">{t('space.name')}</span>
                    <input
                      className="ws-input"
                      autoFocus
                      value={name}
                      maxLength={128}
                      spellCheck={false}
                      onChange={(e) => setName(e.target.value)}
                    />
                  </label>
                )}
                {replace && selected && (
                  <div className="pipe-warning" role="alert">
                    <Codicon name="warning" />
                    <div>
                      {publish('create.replaces', {
                        app: selected.name,
                        workspace: workspace.displayName
                      })}
                      <small>
                        {t('item')}: {selected.id}
                      </small>
                    </div>
                  </div>
                )}
                {!replace && conflict && (
                  <p className="pipe-warning" role="alert">
                    <Codicon name="warning" />
                    {t('errors.nameTaken')}
                  </p>
                )}
                {warning && (
                  <p className="pipe-warning" role="alert">
                    {refusalText(workspace, warning)}
                  </p>
                )}
                <p className="pipe-note">{t('space.later')}</p>
              </>
            )
          )}
          {problem && (
            <div className="alert alert--error" role="alert">
              {problem}
            </div>
          )}
        </div>
        <div className="modal-footer">
          {workspace && (
            <button className="btn btn--ghost pipe-left" onClick={back}>
              <Codicon name="arrow-left" />
              {t('actions.back')}
            </button>
          )}
          <button className="btn btn--ghost" onClick={close}>
            {t('actions.cancel')}
          </button>
          {problem && !result?.needsLogin ? (
            <button
              className="btn"
              onClick={() => (workspace ? setRetryApps((n) => n + 1) : setReload((n) => n + 1))}
            >
              {t('actions.tryAgain')}
            </button>
          ) : (
            workspace && (
              <button className="btn btn--primary" disabled={!ready} onClick={add}>
                {t('space.add')}
              </button>
            )
          )}
        </div>
      </div>
    </div>
  )
}
