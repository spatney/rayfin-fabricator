import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type JSX,
} from 'react'
import type { StudioProject } from '@shared/ipc'
import { translator, useTranslation } from '../../i18n'
import {
  ids,
  portsOf,
  type AppArchitecture,
  type AppIdentityInfo,
  type Identity,
  type ServiceNode,
  type SourceNode
} from '../../model/architecture'
import type { DataModel } from '../../model/parseSchema'
import type { PreviewTrace } from '../../pick/useTouchUp'
import { Codicon } from '../icons'
import ArchitectureInspector from './ArchitectureInspector'
import { LensPanel, LensPicker, lensMarks, MARK_ICONS, SelectionChanges, type Lens } from './ArchitectureLenses'
import { baselineCommit, useChanges, type Baseline } from './changes'
import { connectionsOf, flowDirection, flowTitle, nodeTitle, pathNodes } from './paths'
import { traceNodes, usePreviewReferences } from './previewTrace'
import type { ChatPrompt } from './prompts'
import { loadFabricInfo, type FabricInfo } from './fabricInfo'
import {
  appIdentityName,
  appWorkspaceId,
  deployState,
  FabricMark,
  host,
  hueOf,
  IDENTITY_ICON,
  IDENTITY_LABEL,
  PORT_ARIA,
  PORT_LABEL
} from './util'
import './blueprint.css'

interface Props {
  arch: AppArchitecture
  model: DataModel
  incomplete: boolean
  onOpenHistory?: () => void
  trace: PreviewTrace | null
  onClearTrace: () => void
  project: StudioProject
  /** Whose credentials "the app" uses. */
  appIdentity: AppIdentityInfo
  /** The Fabric workspace the app lives in, by name, when known. */
  workspaceName?: string
  onOpenFile: (path: string, line?: number) => void
  onSendToChat: (display: string, prompt: string, stage?: boolean) => void
  /** Open Add Fabric data in the chat: what's picked waits in the composer. */
  onConnectData?: () => void
  /** Show an entity in the Data model view. */
  onOpenEntity: (entity: string) => void
  /** Show a semantic model (`workspaceId:itemId`) or a SQL source's tables in the Fabric connections view. */
  onOpenFabricData: (key: string) => void
  /** Open Code → Secrets. */
  onOpenSecrets?: () => void
}

interface ViewT {
  scale: number
  tx: number
  ty: number
}

interface Edge {
  id: string
  kind: 'people' | 'source' | 'ghost'
  service?: string
  identity?: Identity
  source?: string
  d: string
  x1: number
  y1: number
  x2: number
  y2: number
}

/** Where a group of sources lives: a Fabric workspace, Fabric itself, Azure or the web. */
export interface Zone {
  id: string
  kind: 'workspace' | 'fabric' | 'azure' | 'web'
  title: string
  meta?: string
  sources: SourceNode[]
}

const MIN_SCALE = 0.3
const MAX_SCALE = 1.8
const FIT_MAX = 1.1
const DRAG_THRESHOLD = 4

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))

/** An element's offset inside `root`, ignoring CSS transforms (so zoom never skews it). */
function offsetWithin(el: HTMLElement, root: HTMLElement): { x: number; y: number } {
  let x = 0
  let y = 0
  let cur: HTMLElement | null = el
  while (cur && cur !== root) {
    x += cur.offsetLeft
    y += cur.offsetTop
    cur = cur.offsetParent as HTMLElement | null
  }
  return { x, y }
}

function curve(x1: number, y1: number, x2: number, y2: number): string {
  const c = Math.max(28, (x2 - x1) * 0.5)
  return `M${x1},${y1} C${x1 + c},${y1} ${x2 - c},${y2} ${x2},${y2}`
}

function FlowArrow({ edge, direction }: { edge: Edge; direction: ReturnType<typeof flowDirection> }): JSX.Element {
  const { x1, y1, x2, y2 } = edge
  const angle = Math.atan2(y2 - y1, (x2 - x1) / 2) * 180 / Math.PI
  return (
    <g className="bp-flow-arrow" transform={`translate(${(x1 + x2) / 2},${(y1 + y2) / 2}) rotate(${angle})`}>
      {direction !== 'in' && <path d="M0 -5 L7 0 L0 5" />}
      {direction !== 'out' && <path d="M0 -5 L-7 0 L0 5" />}
    </g>
  )
}

/** Group the sources by where they live, the app's own workspace first. */
export function zonesOf(arch: AppArchitecture, info: FabricInfo | null, appWs?: string): Zone[] {
  const t = translator('blueprint')
  const zones = new Map<string, Zone>()
  const add = (id: string, make: () => Omit<Zone, 'id' | 'sources'>, src: SourceNode): void => {
    const zone = zones.get(id) ?? { id, ...make(), sources: [] }
    zone.sources.push(src)
    zones.set(id, zone)
  }
  for (const src of arch.sources) {
    if (src.workspaceId) {
      const wsId = src.workspaceId.toLowerCase()
      add(
        `zone:ws:${wsId}`,
        () => {
          const ws = info?.workspaces.get(wsId)
          const kind = wsId === appWs ? t('view.zone.appWorkspace') : t('view.zone.fabricWorkspace')
          const where = ws?.sku ? `${ws.sku}${ws.region ? ` · ${ws.region}` : ''}` : undefined
          return ws?.displayName
            ? { kind: 'workspace', title: ws.displayName, meta: where ? `${kind} · ${where}` : kind }
            : { kind: 'workspace', title: kind, meta: t('view.zone.id', { id: wsId.slice(0, 8) }) }
        },
        src
      )
    } else if (src.vendor === 'fabric') {
      add('zone:fabric', () => ({ kind: 'fabric', title: 'Microsoft Fabric' }), src)
    } else if (src.vendor === 'azure') {
      add('zone:azure', () => ({ kind: 'azure', title: 'Azure' }), src)
    } else {
      add('zone:web', () => ({ kind: 'web', title: t('view.zone.webApis') }), src)
    }
  }
  for (const zone of zones.values()) {
    if (zone.kind !== 'workspace' && zone.sources.every((s) => s.kind === 'audience' || s.kind === 'api')) {
      zone.meta = t('view.zone.calledFromFunctions')
    }
  }
  const rank = (z: Zone): number =>
    z.kind === 'workspace' ? (z.id === `zone:ws:${appWs}` ? 0 : 1) : z.kind === 'fabric' ? 2 : z.kind === 'azure' ? 3 : 4
  return [...zones.values()].sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title))
}

export default function ArchitectureView({
  arch,
  model,
  incomplete,
  trace,
  onClearTrace,
  onOpenHistory,
  project,
  appIdentity,
  workspaceName,
  onOpenFile,
  onSendToChat,
  onConnectData,
  onOpenEntity,
  onOpenFabricData,
  onOpenSecrets
}: Props): JSX.Element {
  const { t, i18n } = useTranslation('blueprint')
  const [lens, setLens] = useState<Lens>('overview')
  const [baseline, setBaseline] = useState<Baseline>(() =>
    baselineCommit(project, 'publish') || !baselineCommit(project, 'message') ? 'publish' : 'message'
  )
  const [expanded, setExpanded] = useState(Boolean(trace))
  const [selected, setSelected] = useState<string | null>(null)
  const [hovered, setHovered] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [view, setView] = useState<ViewT>({ scale: 1, tx: 0, ty: 0 })
  const [edges, setEdges] = useState<Edge[]>([])
  const [stage, setStage] = useState({ w: 0, h: 0 })
  const [panning, setPanning] = useState(false)
  const [measureTick, setMeasureTick] = useState(0)
  const [info, setInfo] = useState<FabricInfo | null>(null)

  const viewportRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const nodeRefs = useRef(new Map<string, HTMLElement>())
  const viewRef = useRef(view)
  viewRef.current = view
  const gesture = useRef<{ startX: number; startY: number; tx0: number; ty0: number; moved: boolean } | null>(null)
  const fitPending = useRef(true)

  const deploy = deployState(project)
  const hasSources = arch.sources.length > 0
  const ports = useMemo(() => portsOf(arch), [arch])
  const usesApp = arch.routes.some((r) => r.identity === 'app')
  const appWs = appWorkspaceId(project)
  // zonesOf names the zones in the language shown, so a new language renames them.
  const language = i18n.language
  const zones = useMemo(() => zonesOf(arch, info, appWs), [arch, info, appWs, language])
  const nameOf = useCallback(
    (src: SourceNode): string => (src.itemId && info?.models.get(src.itemId.toLowerCase())?.name) || src.title,
    [info]
  )
  const connections = useMemo(() => connectionsOf(arch).map((c) => ({
    ...c, source: { ...c.source, title: nameOf(c.source) }
  })), [arch, nameOf])
  const byId = useMemo(() => new Map(connections.map((c) => [c.id, c])), [connections])
  const comparison = useChanges(project, arch, incomplete ? null : model, lens === 'changes' ? baseline : null)
  const references = usePreviewReferences(trace, arch)
  const inferred = useMemo(() => traceNodes(arch, connections, references ?? []), [arch, connections, references])
  const observed = useMemo(() => traceNodes(arch, connections, trace?.activity ?? []), [arch, connections, trace])
  const marks = useMemo(() => lensMarks(lens, connections, comparison, inferred, observed),
    [lens, connections, comparison, inferred, observed])
  const functions = arch.functions?.functions ?? []
  const showFunctions = expanded || Boolean(query.trim() && functions.some((fn) =>
    fn.name.toLowerCase().includes(query.trim().toLowerCase())))

  const pickLens = useCallback((next: Lens): void => {
    if (trace) onClearTrace()
    setSelected(null)
    setHovered(null)
    setQuery('')
    setLens(next)
    setExpanded(next === 'changes')
  }, [trace, onClearTrace])

  // A node that no longer exists (after the app changed) can't stay selected.
  const nodeIds = useMemo(() => {
    const s = new Set<string>([ids.people, ids.app, ids.entry, ...byId.keys()])
    for (const fn of arch.functions?.functions ?? []) s.add(ids.fn(fn))
    for (const svc of arch.services) s.add(svc.id)
    for (const [svc, list] of ports) for (const p of list) s.add(ids.port(svc, p.identity))
    if (usesApp) s.add(ids.identity('app'))
    for (const src of arch.sources) s.add(src.id)
    return s
  }, [arch, ports, usesApp, byId])
  useEffect(() => {
    if (selected && !nodeIds.has(selected)) setSelected(null)
  }, [nodeIds, selected])

  // Refit whenever the set of nodes changes, not on every refresh.
  const shape = useMemo(() => [...nodeIds].sort().join('|'), [nodeIds])
  useLayoutEffect(() => {
    fitPending.current = true
  }, [shape, lens, showFunctions])

  // Fill in workspace and model names from Fabric, quietly.
  useEffect(() => {
    let alive = true
    const workspaceIds = [...new Set(arch.sources.flatMap((s) => (s.workspaceId ? [s.workspaceId] : [])))]
    const modelWorkspaceIds = arch.sources.flatMap((s) => (s.semanticKey && s.workspaceId ? [s.workspaceId] : []))
    void loadFabricInfo({ workspaceIds, modelWorkspaceIds }).then((next) => {
      if (alive) setInfo(next)
    })
    return () => {
      alive = false
    }
  }, [arch])

  const setNodeRef = useCallback(
    (id: string) =>
      (el: HTMLElement | null): void => {
        if (el) nodeRefs.current.set(id, el)
        else nodeRefs.current.delete(id)
      },
    []
  )

  const fit = useCallback((): void => {
    const vp = viewportRef.current
    const st = stageRef.current
    if (!vp || !st) return
    const vw = vp.clientWidth
    const vh = vp.clientHeight
    const cw = st.offsetWidth
    const ch = st.offsetHeight
    if (!vw || !vh || !cw || !ch) return
    const scale = clamp(Math.min(vw / cw, vh / ch, FIT_MAX), MIN_SCALE, MAX_SCALE)
    setView({ scale, tx: (vw - cw * scale) / 2, ty: Math.max(0, (vh - ch * scale) / 2) })
  }, [])

  // Measure the laid-out nodes and route the lines between them. Every line to
  // a source leaves the part that reaches it, from the port for the identity it
  // signs in as, and ends at the source's card.
  useLayoutEffect(() => {
    const st = stageRef.current
    if (!st) return
    const rect = (id: string): { x: number; y: number; w: number; h: number } | null => {
      const el = nodeRefs.current.get(id)
      if (!el) return null
      const p = offsetWithin(el, st)
      return { x: p.x, y: p.y, w: el.offsetWidth, h: el.offsetHeight }
    }
    const app = rect(ids.app)
    const next: Edge[] = []
    const push = (e: Omit<Edge, 'd'>): void => {
      next.push({ ...e, d: curve(e.x1, e.y1, e.x2, e.y2) })
    }
    const people = rect(ids.people)
    if (people && app) {
      const anchor = rect(ids.service('website')) ?? rect(ids.service('signin'))
      push({
        id: ids.entry,
        kind: 'people',
        x1: people.x + people.w,
        y1: people.y + people.h / 2,
        x2: anchor ? anchor.x : app.x,
        y2: anchor ? anchor.y + anchor.h / 2 : app.y + 28
      })
    }
    if (app) {
      for (const r of arch.routes) {
        const part = rect(r.service)
        const port = rect(ids.port(r.service, r.identity))
        const card = rect(r.source)
        if (!part || !port || !card) continue
        push({
          id: ids.connection(r),
          kind: 'source',
          service: r.service,
          identity: r.identity,
          source: r.source,
          x1: part.x + part.w,
          y1: port.y + port.h / 2,
          x2: card.x,
          y2: card.y + card.h / 2
        })
      }
      const ghost = rect('ghost')
      if (ghost) {
        push({ id: 'ghost', kind: 'ghost', x1: app.x + app.w, y1: app.y + app.h / 2, x2: ghost.x, y2: ghost.y + ghost.h / 2 })
      }
    }
    setEdges(next)
    setStage({ w: st.offsetWidth, h: st.offsetHeight })
    if (fitPending.current) {
      fitPending.current = false
      fit()
    }
  }, [arch, zones, ports, measureTick, fit, lens, showFunctions])

  // Re-measure when a node changes size (fonts loading, names arriving from Fabric).
  useEffect(() => {
    const st = stageRef.current
    if (!st || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => setMeasureTick((n) => n + 1))
    ro.observe(st)
    return () => ro.disconnect()
  }, [])

  // Cursor-anchored wheel zoom (non-passive, so the page doesn't scroll).
  useEffect(() => {
    const vp = viewportRef.current
    if (!vp) return
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault()
      const r = vp.getBoundingClientRect()
      const cx = e.clientX - r.left
      const cy = e.clientY - r.top
      const v = viewRef.current
      const scale = clamp(v.scale * Math.exp(-e.deltaY * 0.0015), MIN_SCALE, MAX_SCALE)
      const k = scale / v.scale
      setView({ scale, tx: cx - (cx - v.tx) * k, ty: cy - (cy - v.ty) * k })
    }
    vp.addEventListener('wheel', onWheel, { passive: false })
    return () => vp.removeEventListener('wheel', onWheel)
  }, [])

  const zoomBy = useCallback((k: number): void => {
    const vp = viewportRef.current
    if (!vp) return
    const cx = vp.clientWidth / 2
    const cy = vp.clientHeight / 2
    const v = viewRef.current
    const scale = clamp(v.scale * k, MIN_SCALE, MAX_SCALE)
    const kk = scale / v.scale
    setView({ scale, tx: cx - (cx - v.tx) * kk, ty: cy - (cy - v.ty) * kk })
  }, [])

  // Fit a set of nodes (a selection and what it touches) into view without
  // zooming in past where the person left it; null fits everything.
  const fitTo = useCallback(
    (target: ReadonlySet<string> | null): void => {
      const vp = viewportRef.current
      const st = stageRef.current
      if (!target || !vp || !st) {
        fit()
        return
      }
      let x0 = Infinity
      let y0 = Infinity
      let x1 = -Infinity
      let y1 = -Infinity
      for (const id of target) {
        const el = nodeRefs.current.get(id)
        if (!el) continue
        const p = offsetWithin(el, st)
        x0 = Math.min(x0, p.x)
        y0 = Math.min(y0, p.y)
        x1 = Math.max(x1, p.x + el.offsetWidth)
        y1 = Math.max(y1, p.y + el.offsetHeight)
      }
      const vw = vp.clientWidth
      const vh = vp.clientHeight
      if (!Number.isFinite(x0) || !vw || !vh) return
      const pad = 40
      const scale = clamp(
        Math.min((vw - pad * 2) / (x1 - x0), (vh - pad * 2) / (y1 - y0), viewRef.current.scale, FIT_MAX),
        MIN_SCALE,
        MAX_SCALE
      )
      // Keep the rest of the map visible when it fits. When it doesn't, pan
      // just far enough for the selected path without exposing blank space.
      const place = (size: number, extent: number, center: number): number => {
        const free = size - extent * scale
        return free >= 0 ? free / 2 : clamp(size / 2 - center * scale, free, 0)
      }
      setView({
        scale,
        tx: place(vw, st.offsetWidth, (x0 + x1) / 2),
        ty: place(vh, st.offsetHeight, (y0 + y1) / 2)
      })
    },
    [fit]
  )

  // Opening the details panel narrows the canvas: bring the selection and what it
  // touches into view, gently. Closing it shows the whole app again.
  const [gliding, setGliding] = useState(false)
  const glideTimer = useRef<number | null>(null)
  const glide = useCallback((): void => {
    setGliding(true)
    if (glideTimer.current != null) window.clearTimeout(glideTimer.current)
    glideTimer.current = window.setTimeout(() => setGliding(false), 280)
  }, [])
  useEffect(
    () => () => {
      if (glideTimer.current != null) window.clearTimeout(glideTimer.current)
    },
    []
  )
  const wasOpen = useRef(false)
  const resizingTarget = useRef<Set<string> | null>(null)
  useLayoutEffect(() => {
    const opened = wasOpen.current !== Boolean(selected)
    wasOpen.current = Boolean(selected)
    if (!selected) {
      resizingTarget.current = null
      if (opened) {
        glide()
        fit()
      }
      return
    }
    const near = selected === ids.app ? null : pathNodes(arch, selected)
    resizingTarget.current = near
    glide()
    fitTo(near)
    // Only the selection drives this, so a refresh of the app (a new `arch`)
    // doesn't move the canvas under the person.
  }, [selected, fit, fitTo, glide, lens, showFunctions])

  useEffect(() => {
    const vp = viewportRef.current
    if (!vp || typeof ResizeObserver === 'undefined') return
    let width = vp.clientWidth
    let height = vp.clientHeight
    const observer = new ResizeObserver(() => {
      if (width === vp.clientWidth && height === vp.clientHeight) return
      width = vp.clientWidth
      height = vp.clientHeight
      fitTo(resizingTarget.current)
    })
    observer.observe(vp)
    return () => observer.disconnect()
  }, [fitTo])

  // Escape closes the details panel.
  useEffect(() => {
    if (!selected && lens === 'overview' && !trace) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      if (selected) setSelected(null)
      else pickLens('overview')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selected, lens, trace, pickLens])

  const onPointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return
    if ((e.target as HTMLElement).closest('[data-node], button, a, input')) return
    const v = viewRef.current
    gesture.current = { startX: e.clientX, startY: e.clientY, tx0: v.tx, ty0: v.ty, moved: false }
    viewportRef.current?.setPointerCapture(e.pointerId)
  }, [])

  const onPointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>): void => {
    const g = gesture.current
    if (!g) return
    const dx = e.clientX - g.startX
    const dy = e.clientY - g.startY
    if (!g.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return
    if (!g.moved) {
      g.moved = true
      setPanning(true)
    }
    setView((v) => ({ ...v, tx: g.tx0 + dx, ty: g.ty0 + dy }))
  }, [])

  const endPan = useCallback((e: ReactPointerEvent<HTMLDivElement>): void => {
    const g = gesture.current
    gesture.current = null
    setPanning(false)
    try {
      viewportRef.current?.releasePointerCapture(e.pointerId)
    } catch {
      /* already released */
    }
    // A click on empty canvas (not a drag) clears the selection.
    if (g && !g.moved && e.type === 'pointerup') setSelected(null)
  }, [])

  const select = useCallback((id: string): void => {
    if (id.startsWith('fn:')) setExpanded(true)
    setSelected((cur) => (cur === id ? null : id))
  }, [])

  const sendPrompt = useCallback(
    (p: ChatPrompt): void => onSendToChat(p.display, p.prompt, p.stage),
    [onSendToChat]
  )

  /* ---------------------------- highlighting ---------------------------- */

  // Search dims what doesn't match, like the Data model view.
  const matched = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return null
    const hit = (...texts: (string | undefined)[]): boolean =>
      texts.some((text) => text?.toLowerCase().includes(q))
    const s = new Set<string>()
    for (const svc of arch.services) if (hit(svc.title, svc.summary, svc.meta)) s.add(svc.id)
    if (arch.database?.tables.some((table) => hit(table.name, table.entity))) s.add(ids.service('database'))
    for (const f of arch.functions?.functions ?? []) {
      if (hit(f.name, f.file, ...f.secrets, ...f.hosts, ...f.audiences)) {
        for (const id of pathNodes(arch, ids.fn(f))) s.add(id)
      }
    }
    for (const src of arch.sources) {
      const ws = src.workspaceId ? info?.workspaces.get(src.workspaceId.toLowerCase())?.displayName : undefined
      if (hit(src.title, nameOf(src), src.typeLabel, src.ability, ws, ...src.hosts, ...src.functions, ...src.connectors.map((c) => c.name))) {
        s.add(src.id)
      }
    }
    return s
  }, [query, arch, info, nameOf])

  const focusId = selected ?? hovered
  const lit = useMemo(() => {
    if (focusId) return focusId === ids.app ? null : pathNodes(arch, focusId)
    if (matched || !marks.size) return null
    const highlighted = new Set<string>()
    for (const id of marks.keys()) {
      // A destination marked by a single changed path should not light every path to it.
      if (connections.some((c) => c.source.id === id && marks.has(c.id))) continue
      for (const node of pathNodes(arch, id)) highlighted.add(node)
    }
    return highlighted
  }, [arch, focusId, marks, connections, matched])

  const dim = (id: string): boolean => {
    if (id === ids.app) return false
    if (lit) return !lit.has(id)
    if (matched) return !matched.has(id)
    return false
  }
  const edgeMood = (e: Edge): '' | ' bp-edge--hot' | ' bp-edge--dim' => {
    if (lit) return lit.has(e.id) ? ' bp-edge--hot' : ' bp-edge--dim'
    if (matched) return matched.has(e.source!) || matched.has(e.service!) ? '' : ' bp-edge--dim'
    return ''
  }

  const handlers = (id: string, label: string) => ({
    'data-node': id,
    role: 'button',
    tabIndex: 0,
    'aria-pressed': selected === id,
    'aria-label': label,
    onClick: (e: { stopPropagation: () => void }) => {
      e.stopPropagation()
      select(id)
    },
    onKeyDown: (e: ReactKeyboardEvent) => {
      if (e.target !== e.currentTarget) return
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        select(id)
      }
    },
    onMouseEnter: () => {
      if (!gesture.current) setHovered(id)
    },
    onMouseLeave: () => setHovered((h) => (h === id ? null : h))
  })

  const cls = (base: string, id: string): string =>
    `${base}${selected === id ? ' bp-is-selected' : ''}${dim(id) ? ' bp-is-dim' : ''}${
      lit?.has(id) && selected && (byId.has(selected) || selected.startsWith('fn:')) ? ' bp-on-path' : ''
    }`

  const badge = (id: string): JSX.Element | null => {
    const kinds = marks.get(id)
    if (!kinds?.length) return null
    const kind = kinds[0]
    const text = kind === 'observed' || kind === 'inferred' ? t(`trace.${kind}`) : t(`changes.${kind}`)
    return (
      <span className={`bp-indicator bp-mark--${kind}`} title={text}>
        <Codicon name={MARK_ICONS[kind]} />{kinds.length > 1 ? kinds.length : null}
      </span>
    )
  }

  /* ------------------------------- render ------------------------------- */

  const appWho = appIdentityName(appIdentity, Boolean(project.lastDeploy?.url))
  let stagger = 0
  const enter = (): CSSProperties => (({
    '--i': stagger++
  }) as CSSProperties)

  return (
    <div className="bp-arch" data-lens={lens}>
      <div className="model-toolbar">
        <LensPicker lens={lens} onPick={pickLens} />
        <div className="model-search">
          <Codicon name="search" className="model-search-ico" />
          <input
            className="model-search-input"
            value={query}
            placeholder={t('view.search')}
            aria-label={t('view.search')}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button
              className="model-search-clear"
              aria-label={t('view.clearSearch')}
              onClick={() => setQuery('')}
            >
              <Codicon name="close" />
            </button>
          )}
        </div>
        <div className="model-toolbar-spacer" />
        {deploy.url && (
          <button
            type="button"
            className="model-tool-btn bp-open-app"
            onClick={() => void window.api.openExternal(deploy.url!)}
            title={t('actions.openNamed', { name: host(deploy.url) })}
            aria-label={t('view.openApp')}
          >
            <Codicon name="globe" /> <span>{t('view.openApp')}</span>
          </button>
        )}
        {deploy.portalUrl && (
          <button
            type="button"
            className="model-tool-btn bp-open-app"
            onClick={() => void window.api.openExternal(deploy.portalUrl!)}
            title={t('view.openInPortal')}
            aria-label={t('view.openInFabric')}
          >
            <Codicon name="link-external" /> <span>{t('view.openInFabric')}</span>
          </button>
        )}
        <div className="model-zoom" role="group" aria-label={t('view.zoom')}>
          <button
            className="model-zoom-btn"
            onClick={() => zoomBy(0.8)}
            aria-label={t('view.zoomOut')}
          >
            <Codicon name="zoom-out" />
          </button>
          <button className="model-zoom-label" onClick={fit} title={t('view.fit')}>
            {Math.round(view.scale * 100)}%
          </button>
          <button
            className="model-zoom-btn"
            onClick={() => zoomBy(1.25)}
            aria-label={t('view.zoomIn')}
          >
            <Codicon name="zoom-in" />
          </button>
        </div>
        <button
          className="model-tool-btn"
          onClick={fit}
          title={t('view.fit')}
          aria-label={t('view.fit')}
        >
          <Codicon name="screen-full" />
        </button>
      </div>

      <div className="bp-body">
        <div
          className="bp-viewport"
          ref={viewportRef}
          data-panning={panning ? 'true' : undefined}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endPan}
          onPointerCancel={endPan}
        >
          <div
            className={`bp-canvas${gliding ? ' bp-canvas--glide' : ''}`}
            style={{
              transform: `translate(${Math.round(view.tx)}px, ${Math.round(view.ty)}px) scale(${view.scale})`
            }}
          >
            <div className="bp-stage" ref={stageRef}>
              {/* People */}
              <div className="bp-col bp-col--people">
                <div
                  className={cls('bp-node bp-people', ids.people)}
                  style={enter()}
                  ref={setNodeRef(ids.people)}
                  {...handlers(ids.people, t('view.people.aria'))}
                >
                  <div className="bp-people-head">
                    <div className="bp-faces" aria-hidden="true">
                      {[0, 1, 2].map((i) => (
                        <span key={i} className="bp-face">
                          <Codicon name="person" />
                        </span>
                      ))}
                    </div>
                    <div className="bp-titles">
                      <strong>{t('view.people.title')}</strong>
                      <span>{t('view.people.subtitle')}</span>
                    </div>
                    {badge(ids.people)}
                  </div>
                  <ul className="bp-facts">
                    <li className={arch.config.auth.enabled ? '' : 'bp-fact--danger'}>
                      <Codicon name={arch.config.auth.enabled ? 'shield' : 'unlock'} />
                      <span>
                        {arch.config.auth.enabled
                          ? t('view.people.signIn')
                          : t('view.people.signInOff')}
                      </span>
                    </li>
                  </ul>
                </div>
              </div>

              {/* The app: who it signs in as, and what it's made of; each piece that
                  reaches outside shows the identities its connections leave as */}
              <div className="bp-col bp-col--app">
                <div className={cls('bp-node bp-app', ids.app)} style={enter()} ref={setNodeRef(ids.app)}>
                  <div className="bp-app-top">
                    <div
                      className="bp-app-head"
                      {...handlers(ids.app, t('view.app.aria', { name: arch.name }))}
                    >
                      <span
                        className="bp-mark"
                        style={{ '--hue': hueOf(arch.name) } as CSSProperties}
                        aria-hidden="true"
                      >
                        {arch.name.trim()[0]?.toUpperCase() ?? '?'}
                      </span>
                      <div className="bp-titles">
                        <strong>{arch.name}</strong>
                        <span>
                          {workspaceName
                            ? t('view.app.inWorkspace', { workspace: workspaceName })
                            : t('view.app.fabricApp')}
                        </span>
                      </div>
                      {badge(ids.app)}
                    </div>
                    {usesApp && (
                      <AppIdentityRow
                        who={appWho}
                        servicePrincipal={appIdentity.kind === 'service-principal'}
                        className={cls('bp-row bp-whois', ids.identity('app'))}
                        elRef={setNodeRef(ids.identity('app'))}
                        {...handlers(
                          ids.identity('app'),
                          t('view.appIdentityAria', { who: appWho })
                        )}
                      />
                    )}
                  </div>
                  <div className="bp-section">
                    {arch.services.map((svc) => {
                      const svcPorts = ports.get(svc.id) ?? []
                      const svcDim = dim(svc.id)
                      return (
                        <div
                          key={svc.id}
                          className={cls(`bp-row bp-svc${svcPorts.length || svc.kind === 'functions' ? ' bp-svc--ports' : ''}`, svc.id)}
                          ref={setNodeRef(svc.id)}
                        >
                          <ServiceMain
                            svc={svc}
                            badge={badge(svc.id)}
                            hasPorts={svcPorts.length > 0}
                            counts={svc.kind === 'database' ? arch.database?.counts : undefined}
                            {...handlers(
                              svc.id,
                              t('view.serviceAria', { title: svc.title, summary: svc.summary })
                            )}
                          />
                          {svc.kind === 'functions' && functions.length > 0 && (
                            <div className="bp-handlers">
                              <button type="button" className="bp-port-row" aria-expanded={showFunctions}
                                onClick={() => {
                                  if (selected?.startsWith('fn:')) setSelected(null)
                                  setExpanded(!showFunctions)
                                  if (showFunctions) setQuery('')
                                }}>
                                <Codicon name={showFunctions ? 'chevron-down' : 'chevron-right'} />
                                {t(showFunctions ? 'path.collapse' : 'path.expand')}
                              </button>
                              {showFunctions && functions.map((fn) => {
                                const id = ids.fn(fn)
                                return (
                                  <div key={id} ref={setNodeRef(id)} className={cls('bp-port-row bp-function', id)}
                                    {...handlers(id, t('path.fn', { name: fn.name }))}>
                                    <Codicon name="symbol-method" />
                                    <span className="bp-port-label">{fn.name}</span>
                                    {badge(id)}
                                  </div>
                                )
                              })}
                            </div>
                          )}
                          {svcPorts.length > 0 && (
                            <div className="bp-ports">
                              {svcPorts.map((p) => {
                                const id = ids.port(svc.id, p.identity)
                                return (
                                  <PortRow
                                    key={id}
                                    identity={p.identity}
                                    count={p.count}
                                    className={`bp-port-row bp-port-row--${p.identity}${selected === id ? ' bp-is-selected' : ''}${
                                      !svcDim && dim(id) ? ' bp-is-dim' : ''
                                    }`}
                                    elRef={setNodeRef(id)}
                                    {...handlers(id, t(PORT_ARIA[p.identity], { part: svc.title }))}
                                  />
                                )
                              })}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                </div>
              </div>

              {/* Where it reaches, grouped by where those things live */}
              <div className="bp-col bp-col--zones">
                {hasSources ? (
                  zones.map((zone) => (
                    <section key={zone.id} className={`bp-zone bp-zone--${zone.kind}`} ref={setNodeRef(zone.id)} style={enter()}>
                      <header className="bp-zone-head">
                        <span className="bp-zone-mark" aria-hidden="true">
                          {zone.kind === 'workspace' || zone.kind === 'fabric' ? (
                            <FabricMark size={22} />
                          ) : (
                            <Codicon name={zone.kind === 'azure' ? 'azure' : 'globe'} />
                          )}
                        </span>
                        <span className="bp-zone-titles">
                          <span className="bp-zone-title">{zone.title}</span>
                          {zone.meta && <span className="bp-zone-meta">{zone.meta}</span>}
                        </span>
                      </header>
                      {zone.sources.map((src) => (
                        <SourceRow
                          key={src.id}
                          src={src}
                          name={nameOf(src)}
                          badge={badge(src.id)}
                          className={cls('bp-row bp-src', src.id)}
                          elRef={setNodeRef(src.id)}
                          {...handlers(
                            src.id,
                            t('view.sourceAria', { name: nameOf(src), type: src.typeLabel })
                          )}
                        />
                      ))}
                    </section>
                  ))
                ) : (
                  <div className="bp-node bp-ghost" data-node="ghost" ref={setNodeRef('ghost')} style={enter()}>
                    <span className="bp-ghost-ico" aria-hidden="true">
                      <Codicon name="plug" />
                    </span>
                    <strong>{t('view.ghost.title')}</strong>
                    <span>{t('view.ghost.body')}</span>
                    {onConnectData && (
                      <button
                        type="button"
                        className="btn btn--xs btn--ghost"
                        onClick={onConnectData}
                      >
                        {t('view.ghost.add')}
                      </button>
                    )}
                  </div>
                )}
              </div>

              <svg className="bp-edges" width={stage.w} height={stage.h}>
                {edges.map((e) => {
                  const link = byId.get(e.id)
                  const label = link
                    ? `${flowTitle(link)} · ${t(IDENTITY_LABEL[link.route.identity])}`
                    : nodeTitle(arch, ids.entry)
                  const mark = marks.get(e.id)?.[0]
                  const interactive = e.kind === 'people' || link
                  return (
                    <g
                      key={e.id}
                      className={`bp-edge bp-edge--${e.kind}${e.identity ? ` bp-edge--${e.identity}` : ''}${edgeMood(e)}${mark ? ` bp-mark--${mark}` : ''}`}
                      {...(interactive ? handlers(e.id, label) : { 'aria-hidden': true })}
                    >
                      {interactive && <title>{label}</title>}
                      <path d={e.d} pathLength={1} className="bp-edge-line" />
                      {link && lens === 'overview' ? (
                        <FlowArrow edge={e} direction={flowDirection(link)} />
                      ) : (
                        <path d={e.d} className="bp-edge-flow" />
                      )}
                      <circle cx={e.x1} cy={e.y1} r={3} className="bp-port" />
                      <circle cx={e.x2} cy={e.y2} r={3} className="bp-port" />
                      {interactive && <path d={e.d} className="bp-edge-hit" />}
                    </g>
                  )
                })}
              </svg>
            </div>
          </div>
        </div>

        {selected ? (
          <ArchitectureInspector
            key={selected}
            arch={arch}
            connections={connections}
            notices={<SelectionChanges selected={selected} connections={connections} comparison={comparison} />}
            nodeId={selected}
            project={project}
            deploy={deploy}
            appIdentity={appIdentity}
            workspaceName={workspaceName}
            info={info}
            onClose={() => setSelected(null)}
            onSelect={select}
            onOpenFile={onOpenFile}
            onPrompt={sendPrompt}
            onOpenEntity={onOpenEntity}
            onOpenFabricData={onOpenFabricData}
            onOpenSecrets={onOpenSecrets}
          />
        ) : (lens === 'changes' || trace) && (
          <LensPanel lens={lens} arch={arch} connections={connections}
            baseline={baseline} comparison={comparison} onBaseline={setBaseline}
            trace={trace} inferred={inferred} observed={observed} tracing={references === null}
            onOpenFile={onOpenFile} onOpenHistory={onOpenHistory}
            onSelect={select} onClose={() => pickLens('overview')} />
        )}
      </div>
    </div>
  )
}

/* ------------------------------- parts ------------------------------- */

type RowProps = Omit<JSX.IntrinsicElements['div'], 'ref'> & {
  /** Registers the element for line routing (function components don't get `ref`). */
  elRef: (el: HTMLElement | null) => void
}

/** How each table count reads: keys into the `blueprint` catalog. */
const ACCESS_WORDS = [
  ['ok', 'model.database.scoped'],
  ['warn', 'model.database.signedIn'],
  ['danger', 'model.database.public']
] as const satisfies readonly (readonly [
  keyof NonNullable<AppArchitecture['database']>['counts'],
  string
])[]

function ServiceMain({
  svc,
  counts,
  hasPorts,
  badge,
  ...rest
}: {
  svc: ServiceNode
  badge: JSX.Element | null
  counts?: { ok: number; warn: number; danger: number }
  hasPorts: boolean
} & Omit<JSX.IntrinsicElements['div'], 'ref'>): JSX.Element {
  const { t } = useTranslation('blueprint')
  const danger = svc.issues.find((i) => i.tone === 'danger')
  const shown = counts ? ACCESS_WORDS.filter(([tone]) => counts[tone] > 0) : []
  // Its lines already say where functions and connectors reach.
  const meta = hasPorts && (svc.kind === 'functions' || svc.kind === 'connectors') ? undefined : svc.meta
  return (
    <div className="bp-svc-main" {...rest}>
      <span className="bp-tile">
        <Codicon name={svc.icon} />
      </span>
      <div className="bp-row-text">
        <strong>{svc.title}</strong>
        <span>{svc.summary}</span>
        {svc.status && (
          <span className={`bp-access bp-access--${svc.status.tone}`}>
            <span className="bp-access-item">
              {svc.status.icon ? (
                <Codicon name={svc.status.icon} className="bp-access-ico" />
              ) : (
                <span className={`bp-dot bp-dot--${svc.status.tone}`} />
              )}
              {svc.status.text}
            </span>
          </span>
        )}
        {shown.length > 0 ? (
          <span className="bp-access" title={svc.meta}>
            {shown.map(([tone, word]) => (
              <span key={tone} className="bp-access-item">
                <span className={`bp-dot bp-dot--${tone}`} />
                {t(word, { count: counts![tone] })}
              </span>
            ))}
          </span>
        ) : (
          meta && <span className={`bp-row-meta${svc.kind === 'secrets' ? ' bp-mono' : ''}`}>{meta}</span>
        )}
      </div>
      {badge ?? (danger && <Codicon name="warning" className="bp-flag bp-flag--danger" title={danger.text} />)}
    </div>
  )
}

/** Where a part's connections leave with one identity; its lines start here. */
function PortRow({
  identity,
  count,
  className,
  elRef,
  ...rest
}: { identity: Identity; count: number } & RowProps): JSX.Element {
  const { t } = useTranslation('blueprint')
  return (
    <div className={className} ref={elRef} {...rest}>
      <span className="bp-port-ico" aria-hidden="true">
        <Codicon name={IDENTITY_ICON[identity]} />
      </span>
      <span className="bp-port-label">{t(PORT_LABEL[identity])}</span>
      <span className="bp-port-count" title={t('view.connections', { count })}>
        {count}
      </span>
    </div>
  )
}

/** Whose credentials "the app" signs in with: the owner of the Fabric app item. */
function AppIdentityRow({
  who,
  servicePrincipal,
  className,
  elRef,
  ...rest
}: { who: string; servicePrincipal: boolean } & RowProps): JSX.Element {
  const { t } = useTranslation('blueprint')
  return (
    <div className={className} ref={elRef} {...rest}>
      <span className="bp-tile bp-tile--id" aria-hidden="true">
        <Codicon name={servicePrincipal ? 'server-process' : IDENTITY_ICON.app} />
      </span>
      <div className="bp-row-text">
        <span className="bp-row-kicker">{t('identity.app')}</span>
        <strong title={who}>{who}</strong>
      </div>
    </div>
  )
}

function SourceRow({
  src,
  name,
  badge,
  className,
  elRef,
  ...rest
}: { src: SourceNode; name: string; badge: JSX.Element | null } & RowProps): JSX.Element {
  const { t } = useTranslation('blueprint')
  const danger = src.issues.find((i) => i.tone === 'danger')
  const second =
    (src.kind === 'audience' || src.kind === 'api') && src.functions.length
      ? t('view.calledBy', { functions: src.functions.join(', ') })
      : [src.typeLabel, src.connectors.length > 1
          ? t('view.connections', { count: src.connectors.length }) : src.ability].filter(Boolean).join(' · ')
  return (
    <div className={className} ref={elRef} {...rest}>
      <span className="bp-tile">
        <Codicon name={src.icon} />
      </span>
      <div className="bp-row-text">
        <strong>
          {name}
          {src.supporting && (
            <span className="bp-supporting-tag" title={t('view.supportingTitle')}>
              {t('view.supportingTag')}
            </span>
          )}
        </strong>
        <span>{second}</span>
      </div>
      {badge ?? (danger ? (
        <Codicon name="warning" className="bp-flag bp-flag--danger" title={danger.text} />
      ) : src.issues.length > 0 ? (
        <Codicon name="info" className="bp-flag" title={src.issues[0].text} />
      ) : null)}
    </div>
  )
}
