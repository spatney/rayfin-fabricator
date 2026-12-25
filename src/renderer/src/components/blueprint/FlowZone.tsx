/**
 * The cards on the right of Blueprint's Architecture view: the sources an app
 * connects to and, for its supporting items, what's behind them, drawn as a
 * pipeline that runs towards the app: the semantic models, the lakehouses they
 * read, the notebooks that fill those and, in a frame of their own, the systems
 * the data starts in.
 */
import type { CSSProperties, JSX, ReactNode } from 'react'
import type { SupportingFabricState } from '@shared/ipc'
import { translator, useTranslation } from '../../i18n'
import type { SourceNode } from '../../model/architecture'
import { isPlanned, STAGE, type Feed, type FlowNode, type Lineage } from '../../model/lineage'
import { Codicon } from '../icons'
import {
  itemIcon,
  itemStatus,
  itemTypeLabel,
  refreshState,
  runState,
  stateTitle,
  type ItemState
} from '../supporting/text'
import type { Zone } from './ArchitectureView'
import type { SupportingStates } from './fabricInfo'
import { FabricMark } from './util'

/** What every card on the canvas gets: its selection, its keyboard and mouse, and its place for the lines. */
export type NodeProps = Omit<JSX.IntrinsicElements['div'], 'ref'> & {
  /** Registers the element for line routing (function components don't get `ref`). */
  elRef: (el: HTMLElement | null) => void
}

/* ------------------------------- words ------------------------------- */

export const flowIcon = (node: FlowNode): string =>
  node.origin?.icon ?? itemIcon(node.kind === 'endpoint' ? 'Lakehouse' : (node.item?.type ?? ''))

/** "Lakehouse", "Notebook", or what an original source is. */
export function flowType(node: FlowNode): string {
  if (node.origin?.kind === 'lakehouse') return itemTypeLabel('Lakehouse')
  if (node.origin) return translator('blueprint')(`flow.origin.${node.origin.kind}`)
  // A lakehouse's SQL endpoint is an item of its own, under the same name.
  if (node.kind === 'endpoint') return translator('blueprint')('model.kinds.sqlEndpoint')
  return itemTypeLabel(node.item?.type ?? '')
}

/** The names of a lakehouse's tables: the ones loaded from files, the ones notebooks left, and any others Fabric lists. */
export function tableNames(node: FlowNode, fabric?: SupportingFabricState): string[] {
  const seen = new Map<string, string>()
  for (const name of [
    ...(node.item?.tables ?? []).map((table) => table.name),
    ...(node.item?.written ?? []).map((table) => table.name),
    ...(fabric?.tables ?? [])
  ]) {
    if (!seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), name)
  }
  return [...seen.values()]
}

/** What to know about an item at a glance: what needs attention, else how fresh its data is. */
export function flowState(node: FlowNode, fabric?: SupportingFabricState): ItemState | null {
  const { item, kind } = node
  if (!item || kind === 'endpoint') return null
  const t = translator('supporting')
  const latest =
    kind === 'model'
      ? refreshState(fabric)
      : kind === 'notebook'
        ? runState(fabric, node.ranAt)
        : null
  if (latest?.tone === 'danger') return latest
  const status = itemStatus(item, fabric)
  if (status.tone !== 'ok') return status.text ? status : null
  if (latest) return latest
  return kind === 'model' && !node.used ? { text: t('view.notUsedByApp'), tone: 'idle' } : null
}

/** How data gets from one to the other: "Direct Lake", "Writes 3 tables"… */
export function feedText(flow: Lineage, feed: Feed): string {
  const t = translator('blueprint')
  switch (feed.how) {
    case 'directLake':
    case 'import':
    case 'directQuery':
    case 'mixed':
      return translator('supporting')(`storage.${feed.how}`)
    case 'endpoint':
      return t('model.kinds.sqlEndpoint')
    case 'files':
      return t('flow.how.files', { count: feed.tables.length })
    case 'code':
      return t('flow.how.code')
    case 'reads':
      return t('flow.how.reads', { count: feed.tables.length })
    case 'readsAndWrites':
      return t('flow.how.readsAndWrites')
    default:
      return feed.tables.length && !feed.more
        ? t('flow.how.writes', { count: feed.tables.length })
        : t('flow.how.writesAny', { name: flow.nodes.find((n) => n.id === feed.to)?.name ?? '' })
  }
}

/* ------------------------------- cards ------------------------------- */

/** A dot when something needs attention, and a few words. */
function StateLine({ state }: { state: ItemState }): JSX.Element {
  const dot = { danger: 'danger', warn: 'warn', accent: 'user', ok: '', idle: '' }[state.tone]
  return (
    <span
      className={`bp-row-meta bp-flow-state bp-flow-state--${state.tone}`}
      title={stateTitle(state)}
    >
      {dot && <span className={`bp-dot bp-dot--${dot}`} aria-hidden="true" />}
      <span>{state.text}</span>
    </span>
  )
}

/** A source the app connects to. */
export function SourceRow({
  src,
  badge,
  state,
  className,
  elRef,
  ...rest
}: {
  src: SourceNode
  badge: JSX.Element | null
  state?: ItemState | null
} & NodeProps): JSX.Element {
  const { t } = useTranslation('blueprint')
  const danger = src.issues.find((i) => i.tone === 'danger')
  const second =
    (src.kind === 'audience' || src.kind === 'api') && src.functions.length
      ? t('view.calledBy', { functions: src.functions.join(', ') })
      : [
          src.typeLabel,
          src.connectors.length > 1
            ? t('view.connections', { count: src.connectors.length })
            : src.ability
        ]
          .filter(Boolean)
          .join(' · ')
  return (
    <div className={className} ref={elRef} {...rest}>
      <span className="bp-tile">
        <Codicon name={src.icon} />
      </span>
      <div className="bp-row-text">
        <strong title={src.title}>
          {src.title}
          {src.supporting && (
            <span className="bp-supporting-tag" title={t('view.supportingTitle')}>
              {t('view.supportingTag')}
            </span>
          )}
        </strong>
        <span title={second}>{second}</span>
        {state && <StateLine state={state} />}
      </div>
      {badge ??
        (danger ? (
          <Codicon name="warning" className="bp-flag bp-flag--danger" title={danger.text} />
        ) : src.issues.length > 0 ? (
          <Codicon name="info" className="bp-flag" title={src.issues[0].text} />
        ) : null)}
    </div>
  )
}

/** A supporting item behind the app's sources, or a system its data starts in. */
function FlowCard({
  node,
  fabric,
  badge,
  className,
  elRef,
  ...rest
}: {
  node: FlowNode
  fabric?: SupportingFabricState
  badge: JSX.Element | null
} & NodeProps): JSX.Element {
  const { t } = useTranslation('supporting')
  const tables = node.kind === 'lakehouse' ? tableNames(node, fabric).length : 0
  const state = flowState(node, fabric)
  const second = node.origin
    ? [...node.origin.addresses, ...node.origin.parts].join(', ') || flowType(node)
    : [flowType(node), tables > 0 && t('counts.tables', { count: tables })]
        .filter(Boolean)
        .join(' · ')
  return (
    <div
      className={`${className}${isPlanned(node.item) ? ' bp-is-planned' : ''}`}
      ref={elRef}
      {...rest}
    >
      <span className="bp-tile">
        <Codicon name={flowIcon(node)} />
      </span>
      <div className="bp-row-text">
        <strong title={node.name}>{node.name}</strong>
        <span title={second}>{second}</span>
        {state && <StateLine state={state} />}
      </div>
      {badge}
    </div>
  )
}

/** The dashed edge of the frame it's in. */
export function FrameEdge(): JSX.Element {
  return (
    <svg className="bp-frame" aria-hidden="true">
      <rect />
    </svg>
  )
}

/** A frame's name, and what it is. */
export function ZoneHead({
  zone,
  style
}: {
  zone: { kind: Zone['kind'] | 'origins'; title: string; meta?: string }
  style?: CSSProperties
}): JSX.Element {
  return (
    <header className="bp-zone-head" style={style}>
      <span className="bp-zone-mark" aria-hidden="true">
        {zone.kind === 'workspace' || zone.kind === 'fabric' ? (
          <FabricMark size={22} />
        ) : (
          <Codicon
            name={
              zone.kind === 'azure' ? 'azure' : zone.kind === 'origins' ? 'cloud-download' : 'globe'
            }
          />
        )}
      </span>
      <span className="bp-zone-titles">
        <span className="bp-zone-title" title={zone.title}>
          {zone.title}
        </span>
        {zone.meta && <span className="bp-zone-meta">{zone.meta}</span>}
      </span>
    </header>
  )
}

/* ------------------------------- the pipeline ------------------------------- */

/** The grid lines around the columns, by stage: a frame's edges, its columns, and room between them for the lines. */
function tracks(stages: number[]): {
  template: string
  column: Map<number, number>
  inner: number
} {
  const column = new Map<number, number>()
  const list = ['var(--bp-pad)']
  let inner = 0
  stages.forEach((stage, i) => {
    if (stage === STAGE.origin) {
      // A frame of its own: it isn't in the workspace.
      list.push('var(--bp-pad)', 'var(--bp-gap-out)', 'var(--bp-pad)')
      inner = list.length - 1
    } else if (i > 0) {
      list.push('var(--bp-gap)')
    }
    list.push(stage === STAGE.model ? 'var(--bp-source)' : 'var(--bp-step)')
    column.set(stage, list.length)
  })
  list.push('var(--bp-pad)')
  return { template: list.join(' '), column, inner: inner || list.length + 1 }
}

/**
 * The workspace the app's supporting items are in: the sources the app connects
 * to in its first column, and what's behind them to the right.
 */
export function FlowZone({
  zone,
  sources,
  states,
  badge,
  bind,
  elRef,
  style
}: {
  zone: Zone
  /** The app's sources, by id. */
  sources: ReadonlyMap<string, SourceNode>
  states: SupportingStates | null
  badge: (id: string) => JSX.Element | null
  /** What a card needs from the canvas, by its id, accessible name and classes. */
  bind: (id: string, label: string, base: string) => NodeProps
  elRef: (id: string) => (el: HTMLElement | null) => void
  style?: CSSProperties
}): JSX.Element {
  const { t } = useTranslation('blueprint')
  const flow = zone.flow!
  const stages =
    zone.sources.length && !flow.stages.includes(STAGE.model)
      ? [STAGE.model, ...flow.stages]
      : flow.stages
  const { template, column, inner } = tracks(stages)
  const origins = column.get(STAGE.origin)
  const rows = flow.rows.length + zone.sources.length
  const cell = (
    row: number,
    stage: number,
    content: ReactNode,
    alignSelf?: string
  ): JSX.Element => (
    <div
      key={`${row}:${stage}`}
      className="bp-flow-cell"
      style={{ gridRow: row + 2, gridColumn: column.get(stage), alignSelf }}
    >
      {content}
    </div>
  )
  const source = (src: SourceNode, node?: FlowNode): JSX.Element => (
    <SourceRow
      key={src.id}
      src={src}
      badge={badge(src.id)}
      state={node && flowState(node, states?.get(node.item?.key ?? ''))}
      {...bind(
        src.id,
        t('view.sourceAria', { name: src.title, type: src.typeLabel }),
        'bp-row bp-src'
      )}
    />
  )
  return (
    <div
      className="bp-flow"
      role="group"
      aria-label={zone.title}
      ref={elRef(zone.id)}
      style={{
        ...style,
        gridTemplateColumns: template,
        gridTemplateRows: `repeat(${rows + 1}, auto)`
      }}
    >
      <div className="bp-flow-frame" style={{ gridColumn: `1 / ${inner}` }}>
        <FrameEdge />
      </div>
      <ZoneHead zone={zone} style={{ gridRow: 1, gridColumn: `2 / ${inner - 1}` }} />
      {origins && (
        <>
          <div className="bp-flow-frame" style={{ gridColumn: `${origins - 1} / -1` }}>
            <FrameEdge />
          </div>
          <ZoneHead
            zone={{ kind: 'origins', title: t('flow.origins') }}
            style={{ gridRow: 1, gridColumn: origins }}
          />
        </>
      )}
      {flow.rows.flatMap((columns, row) =>
        columns.map(({ cells, align }, i) =>
          cells.length === 0
            ? null
            : cell(
                row,
                flow.stages[i],
                cells.map(({ id, node }) => {
                  if (!node) return <div key={id} className="bp-flow-lane" ref={elRef(id)} />
                  const src = sources.get(id)
                  if (src) return source(src, node)
                  return (
                    <FlowCard
                      key={id}
                      node={node}
                      fabric={states?.get(node.item?.key ?? '')}
                      badge={badge(id)}
                      {...bind(
                        id,
                        t('view.sourceAria', { name: node.name, type: flowType(node) }),
                        `bp-row bp-src bp-flow-card bp-flow-card--${node.kind}`
                      )}
                    />
                  )
                }),
                align
              )
        )
      )}
      {zone.sources.map((src, i) => cell(flow.rows.length + i, STAGE.model, source(src)))}
    </div>
  )
}
