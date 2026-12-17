import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent
} from 'react'
import { createPortal } from 'react-dom'
import type { ChatPluginId, McpServer } from '@shared/ipc'
import { DATA_KINDS, type DataKind } from '@renderer/fabricData'
import { keyOf, logoModel, type ModelSource } from '@renderer/foundryModels'
import { moveMenuFocus } from '@renderer/menuFocus'
import { menuLayout, type MenuLayout } from '@renderer/menuLayout'
import { reachesPreview, useSuppressPreview } from '@renderer/overlay'
import { useTranslation } from '../../i18n'
import { Codicon, ImageIcon } from '../icons'
import { serverIcon, serverSummary } from '../mcp/mcpConfig'
import { ModelLogo } from '../models/ModelLogo'
import { mcpPluginId, SUPPORTING_ITEMS_PLUGIN, type ChatPlugin } from './plugins'
import fabricSvg from '../../assets/brands/fabric.svg'
import '../models/modelPicker.css'

const MAIN_WIDTH = 236
/** The flyouts are as wide as their words, up to this. */
const FLY_MAX_WIDTH = 300
const GAP = 6
const PLUGINS_WIDTH = 340

/** What each kind of Fabric item lets the app do, in a word or two. */
const DATA_HINT = {
  semanticmodel: 'addMenu.daxOrQuestions',
  warehouse: 'access.readWrite',
  sqldatabase: 'access.readWrite',
  lakehouse: 'access.readOnly',
  dataagent: 'addMenu.askQuestions'
} as const satisfies Record<DataKind, string>

type Fly = 'data' | 'models'

/**
 * The composer's "+" menu, after the model picker: an image, files and folders
 * anywhere on this computer (one system dialog picks both), Fabric data, whose
 * kinds open in a list beside it, and AI models, whose recent ones open beside
 * it. A kind opens Add data and AI on that kind; "Browse all" opens it on its
 * tab; a recent model goes straight into the message. Typing @ in the message
 * box finds the project's own files.
 */
export function AddMenu({
  attaching,
  imageNote,
  onImage,
  onConnectData,
  onConnectModels,
  recentModels = [],
  onAddModel,
  onBrowse
}: {
  attaching: boolean
  /** Why images can't be added (the chosen model can't read them). */
  imageNote?: string
  onImage: () => void
  /** Open Add data and AI on one kind of Fabric item, or on every kind. */
  onConnectData: (kind?: DataKind) => void
  /** Open Add data and AI on its AI models. */
  onConnectModels?: () => void
  /** Models added to messages before, offered to add again. */
  recentModels?: readonly ModelSource[]
  onAddModel?: (model: ModelSource) => void
  /** Pick files and folders on this computer with the system's file dialog. */
  onBrowse: () => void
}): JSX.Element {
  const { t } = useTranslation('chat')
  const [open, setOpen] = useState(false)
  const [fly, setFly] = useState<Fly | null>(null)
  const [layout, setLayout] = useState<MenuLayout>({ side: 'right', style: {} })
  const rootRef = useRef<HTMLDivElement>(null)
  const popRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const mainRef = useRef<HTMLDivElement>(null)
  const flyRef = useRef<HTMLDivElement>(null)
  const modelsSub = Boolean(onAddModel) && recentModels.length > 0
  // The menu reaches over the native preview, which paints over it, with the list
  // beside it, or from a chat column narrower than it. Measured, since the live
  // preview is only stilled while it's covered.
  const [overPreview, setOverPreview] = useState(false)
  useLayoutEffect(() => {
    setOverPreview(open && reachesPreview(popRef.current?.getBoundingClientRect()))
  }, [open, fly, layout])
  useSuppressPreview(overPreview)

  useEffect(() => {
    if (!open) return
    const close = (event: MouseEvent): void => {
      const target = event.target as Node
      if (!rootRef.current?.contains(target) && !popRef.current?.contains(target)) closeMenu(false)
    }
    const resize = (): void => closeMenu(false)
    window.addEventListener('mousedown', close)
    window.addEventListener('resize', resize)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('resize', resize)
    }
  }, [open])

  // Focus the menu's first item when it opens, and the list's when it opens.
  useEffect(() => {
    if (!open) return
    const id = requestAnimationFrame(() =>
      mainRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus()
    )
    return () => cancelAnimationFrame(id)
  }, [open])
  useEffect(() => {
    if (!fly) return
    const id = requestAnimationFrame(() =>
      flyRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus()
    )
    return () => cancelAnimationFrame(id)
  }, [fly])

  function openMenu(): void {
    const r = triggerRef.current?.getBoundingClientRect()
    if (r) setLayout(menuLayout(r, 'up', MAIN_WIDTH + GAP + FLY_MAX_WIDTH + 12))
    setOpen(true)
  }

  function closeMenu(focusTrigger = true): void {
    setOpen(false)
    setFly(null)
    if (focusTrigger) requestAnimationFrame(() => triggerRef.current?.focus())
  }

  function closeFly(): void {
    const was = fly
    setFly(null)
    requestAnimationFrame(() =>
      mainRef.current?.querySelector<HTMLElement>(`[data-sub="${was ?? 'data'}"]`)?.focus()
    )
  }

  const pick = (action: () => void): void => {
    closeMenu(false)
    action()
  }

  const into = layout.side === 'right' ? 'ArrowRight' : 'ArrowLeft'
  const back = layout.side === 'right' ? 'ArrowLeft' : 'ArrowRight'

  function onMainKey(event: KeyboardEvent<HTMLDivElement>): void {
    const sub = (event.target as HTMLElement).dataset?.sub as Fly | undefined
    if (event.key === into && sub) {
      event.preventDefault()
      setFly(sub)
      return
    }
    moveMenuFocus(event, '[role="menuitem"]')
  }

  function onFlyKey(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === back) {
      event.preventDefault()
      closeFly()
      return
    }
    moveMenuFocus(event, '[role="menuitem"]')
  }

  const subItem = (id: Fly, icon: JSX.Element, label: string): JSX.Element => (
    <button
      type="button"
      role="menuitem"
      aria-haspopup="menu"
      aria-expanded={fly === id}
      data-sub={id}
      className={`mp-item mp-sub${fly === id ? ' is-open' : ''}`}
      onClick={() => (fly === id ? closeFly() : setFly(id))}
    >
      {icon}
      <span className="mp-item-label am-label">{label}</span>
      <Codicon name="chevron-right" className="mp-caret" />
    </button>
  )

  return (
    <div
      ref={rootRef}
      className="composer-menu add-menu"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return
        event.preventDefault()
        event.stopPropagation()
        if (fly) closeFly()
        else closeMenu()
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className={`composer-icon-btn${open ? ' is-open' : ''}`}
        onClick={() => (open ? closeMenu(false) : openMenu())}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('addMenu.title')}
        title={t('addMenu.title')}
      >
        {attaching ? <span className="step-spin" aria-hidden="true" /> : <Codicon name="add" />}
      </button>
      {open &&
        createPortal(
          <div
            ref={popRef}
            className={`mp-pop mp-pop--up mp-pop--${layout.side} am-pop`}
            style={layout.style}
          >
            <div
              className="mp-panel am-main"
              role="menu"
              aria-label={t('actions.add')}
              ref={mainRef}
              onKeyDown={onMainKey}
            >
              <button
                type="button"
                role="menuitem"
                className="mp-item"
                disabled={attaching || Boolean(imageNote)}
                title={imageNote}
                onClick={() => pick(onImage)}
              >
                <ImageIcon className="am-icon" />
                <span className="mp-item-text">
                  <span className="mp-item-label">{t('addMenu.image')}</span>
                  {imageNote && <span className="mp-item-desc">{imageNote}</span>}
                </span>
                {!imageNote && <span className="am-hint">{t('addMenu.orPaste')}</span>}
              </button>
              <button
                type="button"
                role="menuitem"
                className="mp-item"
                onClick={() => pick(onBrowse)}
              >
                <Codicon name="files" className="am-icon" />
                <span className="mp-item-label am-label">{t('addMenu.files')}</span>
              </button>
              <div className="mp-sep" role="separator" />
              {subItem(
                'data',
                <img src={fabricSvg} alt="" draggable={false} className="am-icon" />,
                t('addMenu.fabricData')
              )}
              {onConnectModels &&
                (modelsSub ? (
                  subItem(
                    'models',
                    <Codicon name="sparkle" className="am-icon" />,
                    t('addMenu.aiModels')
                  )
                ) : (
                  <button
                    type="button"
                    role="menuitem"
                    className="mp-item"
                    onClick={() => pick(onConnectModels)}
                  >
                    <Codicon name="sparkle" className="am-icon" />
                    <span className="mp-item-label am-label">{t('addMenu.aiModels')}</span>
                    <span className="am-hint">{t('addMenu.foundry')}</span>
                  </button>
                ))}
            </div>
            {fly === 'data' && (
              <div
                className="mp-panel mp-fly am-fly"
                role="menu"
                aria-label={t('addMenu.fabricData')}
                ref={flyRef}
                onKeyDown={onFlyKey}
              >
                {DATA_KINDS.map((k) => (
                  <button
                    key={k.kind}
                    type="button"
                    role="menuitem"
                    className="mp-item"
                    title={k.hint}
                    onClick={() => pick(() => onConnectData(k.kind))}
                  >
                    <Codicon name={k.icon} className="am-icon" />
                    <span className="mp-item-label am-label">{k.label}</span>
                    <span className="am-hint">{t(DATA_HINT[k.kind])}</span>
                  </button>
                ))}
                <div className="mp-sep" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  className="mp-item mp-quiet"
                  onClick={() => pick(() => onConnectData())}
                >
                  <Codicon name="search" className="am-icon" />
                  <span className="mp-item-label am-label">{t('addMenu.browseAll')}</span>
                </button>
              </div>
            )}
            {fly === 'models' && onConnectModels && (
              <div
                className="mp-panel mp-fly am-fly"
                role="menu"
                aria-label={t('addMenu.aiModels')}
                ref={flyRef}
                onKeyDown={onFlyKey}
              >
                {recentModels.map((m) => (
                  <button
                    key={keyOf(m)}
                    type="button"
                    role="menuitem"
                    className="mp-item"
                    title={t('addMenu.modelTitle', {
                      model: m.deployment.model,
                      resource: m.resource.name
                    })}
                    onClick={() => pick(() => onAddModel?.(m))}
                  >
                    <ModelLogo model={logoModel(m.deployment)} className="am-icon" />
                    <span className="mp-item-label am-label">{m.deployment.name}</span>
                    <span className="am-hint">{m.resource.name}</span>
                  </button>
                ))}
                <div className="mp-sep" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  className="mp-item mp-quiet"
                  onClick={() => pick(onConnectModels)}
                >
                  <Codicon name="search" className="am-icon" />
                  <span className="mp-item-label am-label">{t('addMenu.browseModels')}</span>
                </button>
              </div>
            )}
          </div>,
          document.body
        )}
    </div>
  )
}

/**
 * The composer's plugins, beside the "+" menu: services chat can look things up
 * with while it builds, such as Fabric IQ, and the MCP servers you added. Each
 * is off until turned on, and changes from the chat's next message; the trigger
 * names the ones that are on, or counts them when the composer has no room for
 * their names beside the model's (useComposerFit).
 */
export function PluginsMenu({
  plugins,
  servers,
  on,
  supportingItems = false,
  supportingAllowed = false,
  onAllowSupporting,
  disabled = false,
  onToggle,
  onManageServers,
  onMakeTool,
  onLearnMore,
  compact = false
}: {
  /** The plugins chat offers. */
  plugins: readonly ChatPlugin[]
  /** The MCP servers you added. */
  servers: readonly McpServer[]
  /** The ids of the plugins on in this chat. */
  on: readonly string[]
  /** Offer Supporting items: their experiment is on, and it isn't a team app. */
  supportingItems?: boolean
  /** Supporting items change Fabric without asking, for the rest of the session. */
  supportingAllowed?: boolean
  /** Let supporting items change Fabric without asking for the rest of the session, or ask again. */
  onAllowSupporting?: (allowed: boolean) => void
  /** While the assistant is working: plugins change between messages. */
  disabled?: boolean
  onToggle: (plugin: ChatPluginId, on: boolean) => void
  /** Open the MCP servers dialog, adding a server when `add` is set. */
  onManageServers?: (add: boolean) => void
  /** Open the MCP servers dialog on making a tool with Copilot. */
  onMakeTool?: () => void
  onLearnMore?: () => void
  /**
   * Count the plugins that are on rather than name them: there's no room for their
   * names beside the model's. An unseen copy of the names stays, to measure.
   */
  compact?: boolean
}): JSX.Element {
  const { t } = useTranslation('chat')
  const [open, setOpen] = useState(false)
  const [layout, setLayout] = useState<MenuLayout>({ side: 'right', style: {} })
  const rootRef = useRef<HTMLDivElement>(null)
  const popRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  // Wider than the narrowest chat pane, so it can reach over the preview.
  useSuppressPreview(open)

  const supportingOn = supportingItems && on.includes(SUPPORTING_ITEMS_PLUGIN)
  const allowedAll = supportingOn && supportingAllowed
  const onNames = [
    ...plugins.filter((p) => on.includes(p.id)).map((p) => p.name),
    ...(supportingOn ? [t('pluginsMenu.supportingItems')] : []),
    ...servers.filter((s) => on.includes(mcpPluginId(s.id))).map((s) => s.name)
  ]
  const names = onNames.join(', ')
  const enabled = onNames.length
  const titleId = useId()
  const counted = compact && Boolean(names)

  useEffect(() => {
    if (!open) return
    const close = (event: MouseEvent): void => {
      const target = event.target as Node
      if (!rootRef.current?.contains(target) && !popRef.current?.contains(target)) setOpen(false)
    }
    const resize = (): void => setOpen(false)
    window.addEventListener('mousedown', close)
    window.addEventListener('resize', resize)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('resize', resize)
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const id = requestAnimationFrame(() =>
      panelRef.current?.querySelector<HTMLElement>('[role^="menuitem"]:not(:disabled)')?.focus()
    )
    return () => cancelAnimationFrame(id)
  }, [open])

  useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])

  function openMenu(): void {
    const r = triggerRef.current?.getBoundingClientRect()
    if (r) setLayout(menuLayout(r, 'up', PLUGINS_WIDTH + 12))
    setOpen(true)
  }

  function closeMenu(focusTrigger = true): void {
    setOpen(false)
    if (focusTrigger) requestAnimationFrame(() => triggerRef.current?.focus())
  }

  return (
    <div
      ref={rootRef}
      className="composer-menu plugins-menu"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return
        event.preventDefault()
        event.stopPropagation()
        closeMenu()
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className={`${names ? `composer-pill pl-pill${counted ? ' pl-pill--compact' : ''}` : 'composer-icon-btn'}${open ? ' is-open' : ''}`}
        onClick={() => (open ? closeMenu(false) : openMenu())}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={names ? t('pluginsMenu.pluginsOn', { names }) : t('pluginsMenu.plugins')}
        title={
          disabled
            ? t('pluginsMenu.disabled')
            : names
              ? t('pluginsMenu.pluginsOn', { names })
              : t('pluginsMenu.plugins')
        }
      >
        <Codicon name="plug" />
        {names && !counted && <span className="composer-pill-label pl-pill-label">{names}</span>}
        {names && (
          <span className="pl-pill-count" aria-hidden="true">
            {enabled}
          </span>
        )}
      </button>
      {counted && (
        <span className="composer-pill pl-pill pl-pill-ghost" aria-hidden="true">
          <Codicon name="plug" />
          <span className="composer-pill-label pl-pill-label">{names}</span>
        </span>
      )}
      {open &&
        createPortal(
          <div
            ref={popRef}
            className={`mp-pop mp-pop--up mp-pop--${layout.side}`}
            style={layout.style}
          >
            <div
              ref={panelRef}
              className="mp-panel pl-panel"
              role="menu"
              aria-labelledby={titleId}
              onKeyDown={(event) => moveMenuFocus(event, '[role^="menuitem"]')}
            >
              <div className="pl-head">
                <div className="pl-head-text">
                  <span className="pl-title" id={titleId}>
                    {t('pluginsMenu.title')}
                  </span>
                  <span className="pl-sub">{t('pluginsMenu.sub')}</span>
                </div>
                <span className="pl-count">{t('pluginsMenu.enabled', { count: enabled })}</span>
              </div>

              <div className="pl-section" aria-hidden="true">
                <span className="pl-section-title">{t('pluginsMenu.plugins')}</span>
                <span className="pl-section-note">
                  <Codicon name="workspace-trusted" />
                  {t('access.readOnly')}
                </span>
              </div>
              {plugins.map((p) => {
                const isOn = on.includes(p.id)
                return (
                  <button
                    key={p.id}
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={isOn}
                    className="mp-item pl-item"
                    onClick={() => onToggle(p.id, !isOn)}
                  >
                    <span className="pl-logo" aria-hidden="true">
                      <img src={p.logo} alt="" draggable={false} />
                    </span>
                    <span className="mp-item-text">
                      <span className="mp-item-label">
                        {p.name}
                        {p.experiment && (
                          <span className="pl-badge">{t('pluginsMenu.experiment')}</span>
                        )}
                      </span>
                      <span className="mp-item-desc">{p.description}</span>
                    </span>
                    <span
                      className={`switch switch--sm${isOn ? ' switch--on' : ''}`}
                      aria-hidden="true"
                    >
                      <span className="switch-knob" />
                    </span>
                  </button>
                )
              })}

              {supportingItems && (
                <>
                  <div className="mp-sep" role="separator" />
                  <div className="pl-section" aria-hidden="true">
                    <span className="pl-section-title">{t('pluginsMenu.changesFabric')}</span>
                    <span className="pl-section-note">
                      <Codicon name={allowedAll ? 'unlock' : 'shield'} />
                      {allowedAll ? t('pluginsMenu.allowedSession') : t('pluginsMenu.asksFirst')}
                    </span>
                  </div>
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={supportingOn}
                    className="mp-item pl-item"
                    onClick={() => onToggle(SUPPORTING_ITEMS_PLUGIN, !supportingOn)}
                  >
                    <span className="pl-logo pl-logo--tile" aria-hidden="true">
                      <Codicon name="database" />
                    </span>
                    <span className="mp-item-text">
                      <span className="mp-item-label">{t('pluginsMenu.supportingItems')}</span>
                      <span className="mp-item-desc">{t('plugins.supportingItems')}</span>
                    </span>
                    <span
                      className={`switch switch--sm${supportingOn ? ' switch--on' : ''}`}
                      aria-hidden="true"
                    >
                      <span className="switch-knob" />
                    </span>
                  </button>
                  {supportingOn && onAllowSupporting && (
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={supportingAllowed}
                      className="mp-item pl-item"
                      onClick={() => onAllowSupporting(!supportingAllowed)}
                    >
                      <span className="pl-logo pl-logo--tile" aria-hidden="true">
                        <Codicon name="unlock" />
                      </span>
                      <span className="mp-item-text">
                        <span className="mp-item-label">{t('pluginsMenu.allowAll')}</span>
                        <span className="mp-item-desc">{t('pluginsMenu.allowAllDesc')}</span>
                      </span>
                      <span
                        className={`switch switch--sm${supportingAllowed ? ' switch--on' : ''}`}
                        aria-hidden="true"
                      >
                        <span className="switch-knob" />
                      </span>
                    </button>
                  )}
                </>
              )}

              {(servers.length > 0 || onManageServers || onMakeTool) && (
                <>
                  <div className="mp-sep" role="separator" />
                  <div className="pl-section" aria-hidden="true">
                    <span className="pl-section-title">{t('pluginsMenu.mcpServers')}</span>
                  </div>
                  {servers.map((s) => {
                    const id = mcpPluginId(s.id)
                    const isOn = on.includes(id)
                    const summary = serverSummary(s)
                    return (
                      <button
                        key={id}
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={isOn}
                        className="mp-item pl-item pl-item--mcp"
                        title={summary}
                        onClick={() => onToggle(id, !isOn)}
                      >
                        <span className="pl-logo pl-logo--tile" aria-hidden="true">
                          <Codicon name={serverIcon(s)} />
                        </span>
                        <span className="mp-item-text">
                          <span className="mp-item-label">
                            {s.name}
                            {s.readOnly && <span className="pl-badge">{t('access.readOnly')}</span>}
                          </span>
                          <span className="mp-item-desc">{summary}</span>
                        </span>
                        <span
                          className={`switch switch--sm${isOn ? ' switch--on' : ''}`}
                          aria-hidden="true"
                        >
                          <span className="switch-knob" />
                        </span>
                      </button>
                    )
                  })}
                  {servers.length > 0 && (
                    <p className="pl-note">
                      <Codicon name="info" />
                      {t('pluginsMenu.mcpNote')}
                    </p>
                  )}
                  {onManageServers && (
                    <button
                      type="button"
                      role="menuitem"
                      className="mp-item pl-item pl-manage"
                      onClick={() => {
                        closeMenu(false)
                        onManageServers(servers.length === 0)
                      }}
                    >
                      <span
                        className={`pl-logo pl-logo--tile${servers.length ? '' : ' pl-logo--add'}`}
                        aria-hidden="true"
                      >
                        <Codicon name={servers.length ? 'settings-gear' : 'add'} />
                      </span>
                      <span className="mp-item-label">
                        {servers.length ? t('pluginsMenu.manage') : t('pluginsMenu.addServer')}
                      </span>
                    </button>
                  )}
                  {onMakeTool && (
                    <button
                      type="button"
                      role="menuitem"
                      className="mp-item pl-item pl-manage"
                      onClick={() => {
                        closeMenu(false)
                        onMakeTool()
                      }}
                    >
                      <span className="pl-logo pl-logo--tile" aria-hidden="true">
                        <Codicon name="sparkle" />
                      </span>
                      <span className="mp-item-label">{t('pluginsMenu.makeTool')}</span>
                    </button>
                  )}
                </>
              )}

              <div className="mp-sep" role="separator" />
              <p className="pl-note">
                <Codicon name="info" />
                <span>
                  {t('pluginsMenu.note')}
                  {onLearnMore && (
                    <>
                      {' '}
                      <button
                        type="button"
                        role="menuitem"
                        className="pl-learn"
                        onClick={() => {
                          closeMenu(false)
                          onLearnMore()
                        }}
                      >
                        {t('pluginsMenu.learn')}
                      </button>
                    </>
                  )}
                </span>
              </p>
            </div>
          </div>,
          document.body
        )}
    </div>
  )
}
