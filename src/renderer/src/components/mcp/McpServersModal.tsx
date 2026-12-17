import { useEffect, useId, useRef, useState, type JSX } from 'react'
import type {
  ByokProviderStatus,
  McpCheckResult,
  McpServer,
  McpServerInput,
  ToolImportPreview,
  ToolMadeResult
} from '@shared/ipc'
import { authErrorMessage } from '../../authErrors'
import { openDocs } from '../../docsLinks'
import { Trans, useTranslation } from '../../i18n'
import { loadMcpServers, setMcpServers, useMcpServers } from '../../mcpServers'
import { useModalFocus } from '../../modalFocus'
import { useSuppressPreview } from '../../overlay'
import { mcpPluginId } from '../chat/plugins'
import { CheckIcon, Codicon } from '../icons'
import { serverIcon, serverSummary, type ParsedServer } from './mcpConfig'
import { McpServerForm } from './McpServerForm'
import {
  ToolCodeView,
  ToolImport,
  ToolLinks,
  ToolMaker,
  ToolTry,
  UseInChat,
  type ToolChat
} from './MadeTools'
import './mcpServers.css'

/** How many of a server's tools a check lists before "Show all". */
const TOOLS_SHOWN = 8

/** A server to try: Microsoft's documentation, over the web, without signing in. */
const EXAMPLE: ParsedServer = {
  name: 'Microsoft Learn',
  transport: 'http',
  commandLine: '',
  url: 'https://learn.microsoft.com/api/mcp',
  env: [],
  headers: []
}

interface Check {
  running: boolean
  result?: McpCheckResult
}

/**
 * What the dialog shows: the servers, the form that adds or changes one, or,
 * for tools made with Copilot, the tool maker, a tool's code, a try, or a
 * shared tool to add.
 */
type View =
  | { kind: 'list' }
  | { kind: 'form'; server?: McpServer; initial?: ParsedServer; missing?: string[] }
  | { kind: 'make'; server?: McpServer }
  | { kind: 'code'; server: McpServer }
  | { kind: 'try'; server: McpServer; tool?: string }
  | { kind: 'import'; preview: ToolImportPreview }

const LIST: View = { kind: 'list' }

/**
 * MCP servers: the servers you added, which a chat can turn on among its
 * plugins. Add one with the command that starts it or its URL, check that it
 * connects and see its tools, change it, or remove it. The values of a
 * server's environment variables and headers only ever go to the backend.
 * Copilot can make a tool from a description. You can try it, change it,
 * read its code, undo its last change, share it and turn it on in chat.
 */
export default function McpServersModal({
  adding = false,
  making = false,
  chat,
  onClose,
  onChanged
}: {
  /** Open on the form to add a server. */
  adding?: boolean
  /** Open on making a tool with Copilot. */
  making?: boolean
  /** The chat beside the dialog, where a tool you make can be turned on. */
  chat?: { projectId: string; plugins: readonly string[] }
  onClose: () => void
  /** A server was saved or removed: chats that had it on may have changed. */
  onChanged?: () => void
}): JSX.Element {
  const { t } = useTranslation('mcp')
  useSuppressPreview()
  const titleId = useId()
  const formId = useId()
  const dialogRef = useModalFocus<HTMLDivElement>()
  const servers = useMcpServers()
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [view, setView] = useState<View>(
    making ? { kind: 'make' } : adding ? { kind: 'form' } : LIST
  )
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState<string>()
  const [query, setQuery] = useState('')
  const [checks, setChecks] = useState<Record<string, Check>>({})
  const [shownAll, setShownAll] = useState<Record<string, boolean>>({})
  /** The server asking to confirm it's removed. */
  const [confirming, setConfirming] = useState<string | null>(null)
  const [removing, setRemoving] = useState<string | null>(null)
  const [errors, setErrors] = useState<Record<string, string | undefined>>({})
  const [notes, setNotes] = useState<Record<string, string | undefined>>({})
  /** Copilot is making or changing a tool. */
  const [toolRunning, setToolRunning] = useState(false)
  /** Closing was asked while Copilot works: the tool maker asks whether to stop it. */
  const [closing, setClosing] = useState(false)
  /** The tool just made, changed or added, highlighted in the list. */
  const [fresh, setFresh] = useState<string | null>(null)
  const [providers, setProviders] = useState<ByokProviderStatus[]>()
  const [listError, setListError] = useState<string>()
  const [using, setUsing] = useState<string>()
  const [useError, setUseError] = useState<string>()
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (!toolRunning) setClosing(false)
  }, [toolRunning])

  // A different view replaces the focused button. Keep keyboard focus in the
  // dialog unless the new form has already taken it.
  useEffect(() => {
    if (document.activeElement === document.body) {
      dialogRef.current?.querySelector<HTMLElement>('.modal-header button')?.focus()
    }
  }, [dialogRef, view])

  useEffect(() => {
    if (view.kind !== 'list' || !fresh) return
    const timer = window.setTimeout(() => setFresh(null), 2500)
    return () => window.clearTimeout(timer)
  }, [view.kind, fresh])

  useEffect(() => {
    loadMcpServers().then(
      () => {
        if (mountedRef.current) setLoaded(true)
      },
      (reason) => {
        if (!mountedRef.current) return
        setLoaded(true)
        setLoadError(authErrorMessage(reason, t('errors.read')))
      }
    )
    // The keys you saved in Model providers, which an environment variable can get.
    Promise.resolve()
      .then(() => window.api.byok.status())
      .then(
        (status) => {
          if (mountedRef.current) setProviders(status.providers)
        },
        () => {}
      )
  }, [])

  // Escape leaves the form or a tool's view first, then the dialog. While
  // Copilot works, it asks whether to stop it.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || using) return
      if (view.kind === 'list' && query) {
        event.preventDefault()
        setQuery('')
      } else if (view.kind === 'list') onClose()
      else if (toolRunning) setClosing(true)
      else if (!saving) {
        setView(LIST)
        setFormError(undefined)
        setUseError(undefined)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [view, saving, toolRunning, using, query, onClose])

  /** Close, unless Copilot is working: then ask first. */
  function requestClose(): void {
    if (using) return
    if (toolRunning) setClosing(true)
    else onClose()
  }

  function openView(next: View): void {
    setConfirming(null)
    setFormError(undefined)
    setListError(undefined)
    setUseError(undefined)
    setView(next)
  }

  function closeForm(): void {
    setView(LIST)
    setFormError(undefined)
  }

  async function check(id: string): Promise<void> {
    setChecks((all) => ({ ...all, [id]: { running: true } }))
    setErrors((all) => ({ ...all, [id]: undefined }))
    let result: McpCheckResult
    try {
      result = await window.api.mcp.check(id)
    } catch (reason) {
      result = {
        status: 'failed',
        error: authErrorMessage(reason, t('errors.check'))
      }
    }
    if (mountedRef.current) setChecks((all) => ({ ...all, [id]: { running: false, result } }))
  }

  async function save(input: McpServerInput): Promise<void> {
    setSaving(true)
    setFormError(undefined)
    const before = new Set(servers.map((s) => s.id))
    try {
      const next = await window.api.mcp.save(input)
      setMcpServers(next)
      onChanged?.()
      if (!mountedRef.current) return
      setQuery('')
      closeForm()
      // Check it straight away: whether it starts, and what it offers.
      const saved = input.id ?? next.find((s) => !before.has(s.id))?.id
      if (saved) void check(saved)
    } catch (reason) {
      if (mountedRef.current) setFormError(authErrorMessage(reason, t('errors.save')))
    } finally {
      if (mountedRef.current) setSaving(false)
    }
  }

  async function remove(server: McpServer): Promise<void> {
    setConfirming(null)
    setRemoving(server.id)
    try {
      const next = await window.api.mcp.remove(server.id)
      setMcpServers(next)
      onChanged?.()
      if (mountedRef.current) {
        if (!next.length) setQuery('')
        setChecks((all) => {
          const rest = { ...all }
          delete rest[server.id]
          return rest
        })
      }
    } catch (reason) {
      if (mountedRef.current) {
        setErrors((all) => ({
          ...all,
          [server.id]: authErrorMessage(reason, t('errors.remove'))
        }))
      }
    } finally {
      if (mountedRef.current) setRemoving(null)
    }
  }

  /** Copilot made or changed a tool, or a shared one was added: it started, with these tools. */
  function madeTool(result: ToolMadeResult): void {
    setMcpServers(result.servers)
    onChanged?.()
    if (!mountedRef.current) return
    setQuery('')
    setFresh(result.id)
    setChecks((all) => ({
      ...all,
      [result.id]: { running: false, result: { status: 'connected', tools: result.tools } }
    }))
  }

  /** The last change to a tool was undone: check it again, as it is now. */
  function undoneTool(id: string, next: McpServer[]): void {
    setMcpServers(next)
    onChanged?.()
    if (!mountedRef.current) return
    setQuery('')
    setFresh(id)
    void check(id)
  }

  async function undoChange(server: McpServer): Promise<void> {
    undoneTool(server.id, await window.api.toolMaker.undo(server.id))
  }

  /** Turns a tool on in the chat beside the dialog, and closes the dialog. */
  async function useInChat(server: McpServer): Promise<void> {
    if (!chat || using) return
    setUsing(server.id)
    setUseError(undefined)
    try {
      await window.api.chat.setPlugin(chat.projectId, mcpPluginId(server.id), true)
      onChanged?.()
      if (mountedRef.current) onClose()
    } catch (reason) {
      if (mountedRef.current) setUseError(authErrorMessage(reason, t('tools.errors.use')))
    } finally {
      if (mountedRef.current) setUsing(undefined)
    }
  }

  async function exportTool(server: McpServer): Promise<void> {
    setErrors((all) => ({ ...all, [server.id]: undefined }))
    setNotes((all) => ({ ...all, [server.id]: undefined }))
    try {
      const path = await window.api.toolMaker.export(server.id)
      if (path && mountedRef.current) {
        setNotes((all) => ({ ...all, [server.id]: t('card.exported', { path }) }))
      }
    } catch (reason) {
      if (mountedRef.current) {
        setErrors((all) => ({
          ...all,
          [server.id]: authErrorMessage(reason, t('tools.errors.export'))
        }))
      }
    }
  }

  async function pickImport(): Promise<void> {
    setListError(undefined)
    try {
      const preview = await window.api.toolMaker.pickImport()
      if (preview && mountedRef.current) openView({ kind: 'import', preview })
    } catch (reason) {
      if (mountedRef.current) setListError(authErrorMessage(reason, t('tools.errors.import')))
    }
  }

  const busy = saving || removing !== null || Boolean(using)
  const toolChat = chat && { plugins: chat.plugins, using, onUse: useInChat }
  const tryTool = (server: McpServer, tool?: string): void =>
    openView({ kind: 'try', server, tool })
  const changeTool = (server: McpServer): void => openView({ kind: 'make', server })
  const showCode = (server: McpServer): void => openView({ kind: 'code', server })
  const needle = query.trim().toLocaleLowerCase()
  const matches = needle
    ? servers.filter((server) => {
        const tools = checks[server.id]?.result?.tools ?? []
        return [
          server.name,
          serverSummary(server),
          ...tools.flatMap((tool) => [tool.name, tool.description])
        ].some((text) => text?.toLocaleLowerCase().includes(needle))
      })
    : servers
  const groups = [
    { label: t('card.made'), items: matches.filter((s) => s.made) },
    { label: t('otherServers'), items: matches.filter((s) => !s.made) }
  ]
  const hasMade = servers.some((server) => server.made)

  function renderCard(server: McpServer): JSX.Element {
    const { id } = server
    return (
      <ServerCard
        key={id}
        server={server}
        chat={toolChat}
        check={checks[id]}
        showAll={Boolean(needle || shownAll[id])}
        busy={busy}
        removing={removing === id}
        confirming={confirming === id}
        error={errors[id]}
        note={notes[id]}
        fresh={fresh === id}
        onCheck={() => void check(id)}
        onEdit={() => openView({ kind: 'form', server })}
        onShowAll={() => setShownAll((all) => ({ ...all, [id]: true }))}
        onAskRemove={() => setConfirming(id)}
        onCancelRemove={() => setConfirming(null)}
        onRemove={() => void remove(server)}
        onTry={(tool) => tryTool(server, tool)}
        onChangeTool={changeTool}
        onCode={showCode}
        onExport={() => void exportTool(server)}
      />
    )
  }

  const title =
    view.kind === 'form'
      ? view.server
        ? t('editServer', { name: view.server.name })
        : t('addServer')
      : view.kind === 'make'
        ? view.server
          ? t('tools.changeTitle', { name: view.server.name })
          : t('tools.makeTitle')
        : view.kind === 'code'
          ? t('tools.codeTitle', { name: view.server.name })
          : view.kind === 'try'
            ? t('tools.tryTitle', { name: view.server.name })
            : view.kind === 'import'
              ? t('tools.importTitle')
              : t('title')

  return (
    <div className="modal-backdrop" onClick={() => view.kind === 'list' && requestClose()}>
      <div
        className={`modal mcp-modal${view.kind === 'make' && !view.server ? ' mcp-modal--maker' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={dialogRef}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-header">
          <h2 id={titleId}>
            {view.kind === 'make' && <Codicon name="sparkle" />}
            {view.kind === 'try' && <Codicon name="play" />}
            {view.kind === 'code' && <Codicon name="code" />}
            {title}
          </h2>
          <button
            className="btn btn--sm btn--ghost"
            disabled={Boolean(using)}
            onClick={requestClose}
            aria-label={t('close')}
          >
            <Codicon name="close" />
          </button>
        </div>
        {useError && (
          <div className="alert alert--error mcp-use-error" role="alert">
            {useError}
          </div>
        )}

        {view.kind === 'make' ? (
          <ToolMaker
            key={view.server?.made?.updatedAt ?? 'new'}
            server={view.server}
            providers={providers}
            chat={toolChat}
            closing={closing}
            onMade={madeTool}
            onRunning={setToolRunning}
            onBack={() => openView(LIST)}
            onTry={tryTool}
            onChangeTool={changeTool}
            onCode={showCode}
            onAddKeys={(server, missing) => openView({ kind: 'form', server, missing })}
            onUndo={undoChange}
            onCloseAnswer={(close) => (close ? onClose() : setClosing(false))}
          />
        ) : view.kind === 'code' ? (
          <ToolCodeView
            server={view.server}
            onBack={() => openView(LIST)}
            onUndone={(next) => {
              const id = view.server.id
              undoneTool(id, next)
              setNotes((all) => ({ ...all, [id]: t('card.undone') }))
              openView(LIST)
            }}
          />
        ) : view.kind === 'try' ? (
          <ToolTry
            server={view.server}
            initialTool={view.tool}
            chat={toolChat}
            onChangeTool={changeTool}
            onCode={showCode}
            onEdit={() => openView({ kind: 'form', server: view.server })}
            onBack={() => openView(LIST)}
          />
        ) : view.kind === 'import' ? (
          <ToolImport
            preview={view.preview}
            providers={providers}
            onAdded={(result) => {
              madeTool(result)
              openView(LIST)
            }}
            onBack={() => openView(LIST)}
          />
        ) : (
          <>
            <div className="modal-body mcp-body">
              {view.kind === 'form' ? (
                <McpServerForm
                  id={formId}
                  server={view.server}
                  initial={view.initial}
                  missing={view.missing}
                  providers={providers}
                  busy={saving}
                  error={formError}
                  onSubmit={(input) => void save(input)}
                />
              ) : (
                <>
                  <p className="modal-sub mcp-lead">
                    <Trans t={t} i18nKey="lead" components={{ b: <strong /> }} />
                  </p>
                  {!loaded ? (
                    <p className="acct-note">{t('status.loading')}</p>
                  ) : loadError ? (
                    <p className="acct-error" role="alert">
                      {loadError}
                    </p>
                  ) : (
                    <>
                      <div className={`mcp-add${servers.length ? '' : ' mcp-add--empty'}`}>
                        <div className="mcp-add-group">
                          <button
                            className="btn btn--sm mcp-new-tool"
                            disabled={busy}
                            onClick={() => openView({ kind: 'make' })}
                          >
                            <Codicon name="sparkle" />
                            {t('tools.make')}
                          </button>
                          {!servers.length && <p>{t('tools.intro')}</p>}
                          <button
                            className="btn btn--sm btn--ghost"
                            disabled={busy}
                            onClick={() => void pickImport()}
                          >
                            <Codicon name="folder-opened" />
                            {t('tools.addShared')}
                          </button>
                        </div>
                        <div className="mcp-add-group">
                          <button
                            className="btn btn--sm"
                            disabled={busy}
                            onClick={() => openView({ kind: 'form' })}
                          >
                            <Codicon name="add" />
                            {t('add')}
                          </button>
                          {!servers.length && (
                            <>
                              <p>{t('empty')}</p>
                              <button
                                className="btn btn--sm btn--ghost"
                                title={t('tryExample')}
                                onClick={() => openView({ kind: 'form', initial: EXAMPLE })}
                              >
                                <Codicon name="book" />
                                {t('addExample')}
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                      {listError && (
                        <p className="acct-error" role="alert">
                          {listError}
                        </p>
                      )}
                      {(servers.length > 1 || query) && (
                        <div className="mcp-search">
                          <Codicon name="search" />
                          <input
                            className="field-input"
                            type="search"
                            aria-label={t('search')}
                            placeholder={t('search')}
                            value={query}
                            onChange={(event) => {
                              setQuery(event.target.value)
                              setConfirming(null)
                            }}
                          />
                        </div>
                      )}
                      {needle && !matches.length && (
                        <p className="acct-note" role="status">
                          {t('noMatches')}
                        </p>
                      )}
                      {groups.map(
                        ({ label, items }) =>
                          items.length > 0 && (
                            <div
                              key={label}
                              className="mcp-group"
                              role="group"
                              aria-label={hasMade ? label : t('title')}
                            >
                              {hasMade && (
                                <div className="mcp-group-label">
                                  {label} <span>{items.length}</span>
                                </div>
                              )}
                              {items.map(renderCard)}
                            </div>
                          )
                      )}
                    </>
                  )}
                </>
              )}
            </div>

            <div className="modal-footer">
              <button
                className="btn btn--sm btn--link mcp-help"
                onClick={() => openDocs('mcpServers')}
              >
                {t('help')}
              </button>
              {view.kind === 'form' ? (
                <>
                  <button className="btn btn--ghost" disabled={saving} onClick={closeForm}>
                    {t('actions.cancel')}
                  </button>
                  <button
                    type="submit"
                    form={formId}
                    className="btn btn--primary"
                    disabled={saving}
                  >
                    {saving ? t('status.saving') : t('actions.save')}
                  </button>
                </>
              ) : (
                <button className="btn btn--primary" disabled={Boolean(using)} onClick={onClose}>
                  {t('actions.done')}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

/** One server: what it runs or where it is, how its last check went, and what you can do with it. */
function ServerCard({
  server,
  chat,
  check,
  showAll,
  busy,
  removing,
  confirming,
  error,
  note,
  fresh,
  onCheck,
  onEdit,
  onShowAll,
  onAskRemove,
  onCancelRemove,
  onRemove,
  onTry,
  onChangeTool,
  onCode,
  onExport
}: {
  server: McpServer
  chat?: ToolChat
  check?: Check
  showAll: boolean
  busy: boolean
  removing: boolean
  confirming: boolean
  error?: string
  /** What happened, such as where it was exported. */
  note?: string
  /** It was just made, changed or added: it's brought into view and marked. */
  fresh: boolean
  onCheck: () => void
  onEdit: () => void
  onShowAll: () => void
  onAskRemove: () => void
  onCancelRemove: () => void
  onRemove: () => void
  onTry: (tool?: string) => void
  onChangeTool: (server: McpServer) => void
  onCode: (server: McpServer) => void
  onExport: () => void
}): JSX.Element {
  const { t } = useTranslation('mcp')
  const cardRef = useRef<HTMLElement>(null)
  const summary = serverSummary(server)
  const running = Boolean(check?.running)
  const result = running ? undefined : check?.result
  const tools = result?.tools ?? []
  const shown = showAll ? tools : tools.slice(0, TOOLS_SHOWN)
  useEffect(() => {
    if (fresh) cardRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [fresh])
  return (
    <section
      ref={cardRef}
      className={`acct-card mcp-card${server.made ? ' mcp-card--made' : ''}${result?.status === 'failed' ? ' acct-card--error' : ''}${
        fresh ? ' mcp-card--fresh' : ''
      }`}
      aria-label={server.name}
    >
      <div className="acct-head">
        <span className="acct-ico" aria-hidden="true">
          <Codicon name={serverIcon(server)} />
        </span>
        <h3 className="acct-title">
          <span className="mcp-name">{server.name}</span>
          {server.readOnly && <span className="acct-badge">{t('card.readOnly')}</span>}
          {running ? (
            <span className="acct-chip acct-chip--checking">{t('status.checking')}</span>
          ) : result?.status === 'connected' ? (
            <span
              className="acct-ok"
              role="img"
              aria-label={t('card.connected')}
              title={t('card.connected')}
            >
              <CheckIcon />
            </span>
          ) : result?.status === 'needs-sign-in' ? (
            <span className="acct-chip">{t('card.signsIn')}</span>
          ) : result?.status === 'failed' ? (
            <span className="acct-chip acct-chip--error">{t('card.failed')}</span>
          ) : null}
        </h3>
        <p
          className={`acct-purpose mcp-summary${server.made ? ' mcp-summary--made' : ''}`}
          title={summary}
        >
          {summary}
        </p>
        <div className="acct-head-action">
          <button
            className="btn btn--xs btn--ghost"
            disabled={busy || running}
            aria-label={t('card.checkLabel', { name: server.name })}
            title={t('card.checkTitle')}
            onClick={onCheck}
          >
            {running ? t('status.checking') : t('card.check')}
          </button>
          <button
            className="btn btn--xs btn--ghost"
            disabled={busy}
            aria-label={server.made ? undefined : t('editServer', { name: server.name })}
            title={t('editServer', { name: server.name })}
            onClick={onEdit}
          >
            {server.made ? t('card.settings') : t('actions.edit')}
          </button>
          <button
            className="btn btn--xs btn--ghost acct-quiet"
            disabled={busy}
            aria-label={t('card.removeLabel', { name: server.name })}
            onClick={onAskRemove}
          >
            {removing ? t('card.removing') : t('actions.remove')}
          </button>
        </div>
      </div>
      {(confirming || error || result || note || server.made) && (
        <div className="acct-foot">
          {server.made && (
            <div className="mcp-made-actions">
              <button
                type="button"
                className="btn btn--xs mcp-action-try"
                disabled={busy}
                aria-label={t('card.tryLabel', { name: server.name })}
                onClick={() => onTry()}
              >
                <Codicon name="play" />
                {t('card.try')}
              </button>
              <ToolLinks
                server={server}
                disabled={busy}
                onChangeTool={onChangeTool}
                onCode={onCode}
              />
              <button
                type="button"
                className="btn btn--xs btn--ghost"
                disabled={busy}
                aria-label={t('card.exportLabel', { name: server.name })}
                onClick={onExport}
              >
                <Codicon name="export" />
                {t('card.export')}
              </button>
              {chat && <UseInChat chat={chat} server={server} disabled={busy} />}
            </div>
          )}
          {confirming && (
            <div className="mcp-confirm">
              <span className="acct-confirm">{t('card.confirmRemove', { name: server.name })}</span>
              <button className="btn btn--xs btn--danger" onClick={onRemove}>
                {t('actions.remove')}
              </button>
              <button className="btn btn--xs btn--ghost" onClick={onCancelRemove}>
                {t('actions.cancel')}
              </button>
            </div>
          )}
          {result?.status === 'connected' && (
            <div className="mcp-tools">
              <span className="acct-note">
                {tools.length === 0 ? t('card.noTools') : t('card.tools', { count: tools.length })}
              </span>
              {tools.length > 0 && (
                <ul
                  className="mcp-tool-list"
                  aria-label={t('card.toolsLabel', { name: server.name })}
                >
                  {shown.map((tool) => (
                    <li key={tool.name}>
                      {server.made ? (
                        <button
                          type="button"
                          className="mcp-tool"
                          disabled={busy}
                          title={tool.description}
                          aria-label={t('card.tryLabel', { name: tool.name })}
                          onClick={() => onTry(tool.name)}
                        >
                          <Codicon name="play" />
                          {tool.name}
                        </button>
                      ) : (
                        <span className="mcp-tool" title={tool.description}>
                          {tool.name}
                        </span>
                      )}
                    </li>
                  ))}
                  {shown.length < tools.length && (
                    <li>
                      <button type="button" className="btn btn--xs btn--ghost" onClick={onShowAll}>
                        {t('card.showAll', { total: tools.length })}
                      </button>
                    </li>
                  )}
                </ul>
              )}
            </div>
          )}
          {result?.status === 'needs-sign-in' && (
            <p className="acct-note">{t('card.needsSignIn')}</p>
          )}
          {result?.error && (
            <p className="acct-error" role="alert">
              {result.error}
            </p>
          )}
          {error && (
            <p className="acct-error" role="alert">
              {error}
            </p>
          )}
          {note && <p className="acct-note">{note}</p>}
        </div>
      )}
    </section>
  )
}
