import { translator } from '../../i18n'
import {
  callsSource,
  connectorAbility,
  connectorIdentity,
  connectorKind,
  ids,
  routesThrough,
  SQL_CONNECTOR_TYPES,
  sqlSourceKey,
  type AppArchitecture,
  type FunctionInfo,
  type Route,
  type ServiceKind,
  type SourceNode
} from '../../model/architecture'
import { bothWays, flowThrough, isFeed, neighbours, type Feed, type FlowNode, type Lineage } from '../../model/lineage'

export interface Connection {
  id: string
  route: Route
  from: string
  source: SourceNode
  functions: FunctionInfo[]
}

/** The direction in which a connector can move data. For functions the
 * arrow represents the outbound call, not a claim about its payload. */
export function flowDirection({ route, source }: Connection): 'in' | 'out' | 'both' {
  if (route.service === ids.service('website')) return 'in'
  const operations = source.connectors
    .flatMap((c) => (c.operations.length ? c.operations : connectorKind(c.type).defaultOps))
    .map((op) => op.toLowerCase())
  const reads = operations.some((op) => op === 'read' || op === 'executequery')
  const writes = operations.some((op) =>
    ['create', 'update', 'delete', 'executecommand'].includes(op)
  )
  return reads ? (writes ? 'both' : 'in') : 'out'
}

export function flowTitle(connection: Connection): string {
  const direction = flowDirection(connection)
  const arrow = direction === 'both' ? '↔' : direction === 'in' ? '←' : '→'
  return `${connection.from} ${arrow} ${connection.source.title}`
}

/** A card can combine several routes to an item. Never use one route's
 * permissions, files or actions to explain another. */
export function connectionsOf(arch: AppArchitecture): Connection[] {
  const t = translator('blueprint')
  const sources = new Map(arch.sources.map((s) => [s.id, s]))
  return arch.routes.flatMap((route): Connection[] => {
    const item = sources.get(route.source)
    if (!item || route.service === ids.service('secrets')) return []
    const from =
      arch.services.find((s) => s.id === route.service)?.title ?? t('model.website.title')
    const id = ids.connection(route)
    const source = { ...item, identity: route.identity }
    if (route.service === ids.service('website')) {
      source.ability = t('model.abilities.daxQueries')
      source.connectors = []
      source.files = ['fabric.yaml']
      source.issues = []
      source.tablesKey = undefined
    } else if (route.service === ids.service('connectors')) {
      const connectors = item.connectors.filter(
        (c) => connectorIdentity(c).identity === route.identity
      )
      source.connectors = connectors
      source.ability = [...new Set(connectors.map(connectorAbility))].join(' · ')
      source.issues = connectors.flatMap((c) => connectorIdentity(c).issues)
      source.files = [arch.configFile]
      source.modelAliases = []
      const sql = connectors.find((c) => SQL_CONNECTOR_TYPES.has(c.type))
      source.tablesKey = sql && sqlSourceKey(sql.name)
    }
    const functions = (arch.functions?.functions ?? []).filter((f) => callsSource(f, item))
    return [{ id, route, from, source, functions }]
  })
}

/** The app's parts its website uses, as its code says. */
export function usedParts(arch: AppArchitecture): string[] {
  const use = arch.website
  if (!use) return []
  const used: Partial<Record<ServiceKind, boolean>> = {
    database: use.tables.length > 0,
    storage: use.storage,
    functions: use.functions.length > 0,
    connectors: use.connectors.length > 0
  }
  return arch.services.flatMap((s) => (used[s.kind] ? [s.id] : []))
}

/** Whether the website uses what's lit of a part: one of its connectors, or one of its functions. */
function usesLit(arch: AppArchitecture, part: string, nodes: ReadonlySet<string>): boolean {
  if (part === ids.service('connectors')) {
    const lit = arch.sources.filter((s) => nodes.has(s.id)).flatMap((s) => s.connectors)
    return lit.some((c) => arch.website?.connectors.includes(c.name))
  }
  if (part === ids.service('functions')) {
    const lit = (arch.functions?.functions ?? []).filter((f) => nodes.has(ids.fn(f)))
    return lit.some((f) => arch.website?.functions.includes(f.name))
  }
  return true
}

export function entryService(arch: AppArchitecture): string {
  return ids.service(arch.config.hosting.enabled ? 'website' : 'signin')
}

/** Where a feed's data comes from and goes, from the app outwards like its other lines. */
export function feedTitle(flow: Lineage, feed: Feed): string {
  const name = (id: string): string => flow.nodes.find((n) => n.id === id)?.name ?? id
  if (feed.how === 'reads') return `${name(feed.from)} → ${name(feed.to)}`
  return `${name(feed.to)} ${bothWays(feed) ? '↔' : '←'} ${name(feed.from)}`
}

/** The supporting item or original source a node is, unless it's one of the app's own sources. */
export function flowNode(arch: AppArchitecture, id: string): FlowNode | undefined {
  return arch.sources.some((s) => s.id === id) ? undefined : arch.lineage?.nodes.find((n) => n.id === id)
}

export const feedOf = (arch: AppArchitecture, id: string): Feed | undefined =>
  isFeed(id) ? arch.lineage?.feeds.find((f) => f.id === id) : undefined

/**
 * Everything on the way through `focus`, shared by the canvas, lens lists, search
 * and keyboard selection: the app's paths, and what's behind the sources they
 * reach, back to where the data starts.
 */
export function pathNodes(arch: AppArchitecture, focus: string): Set<string> {
  const flow = arch.lineage
  const behind = flowNode(arch, focus) || feedOf(arch, focus)
  if (!flow || !behind) {
    const nodes = appPath(arch, focus)
    if (flow) {
      for (const src of arch.sources) {
        if (nodes.has(src.id)) for (const id of flowThrough(flow, src.id).up) nodes.add(id)
      }
    }
    return nodes
  }
  const { up, down } = flowThrough(flow, focus)
  const nodes = new Set([...up, ...down])
  for (const src of arch.sources) {
    if (down.has(src.id)) for (const id of appPath(arch, src.id)) nodes.add(id)
  }
  return nodes
}

/**
 * What to bring into view with `focus`: what it's directly connected to. A whole
 * pipeline is too wide to read beside its details, and stays lit past the edge.
 */
export function closeNodes(arch: AppArchitecture, focus: string): Set<string> {
  const flow = arch.lineage
  const feed = feedOf(arch, focus)
  if (feed) return new Set([feed.from, feed.to])
  const nodes = flowNode(arch, focus) ? new Set([focus]) : appPath(arch, focus, false)
  if (!flow) return nodes
  for (const id of [focus, ...arch.sources.flatMap((s) => (nodes.has(s.id) ? [s.id] : []))]) {
    for (const node of neighbours(flow, id)) nodes.add(node)
  }
  return nodes
}

/**
 * The app's own path through `focus`: its people, parts, identities and sources,
 * and with `website`, back through the website that uses them.
 */
export function appPath(arch: AppArchitecture, focus: string, website = true): Set<string> {
  const nodes = new Set([focus])
  if (focus === ids.entry || focus === ids.people) nodes.add(entryService(arch))
  const handler = arch.functions?.functions.find((f) => ids.fn(f) === focus)
  if (handler) {
    nodes.add(ids.service('functions'))
    if (handler.secrets.length) nodes.add(ids.service('secrets'))
    if (handler.data) nodes.add(ids.service('database'))
    if (handler.storage) nodes.add(ids.service('storage'))
  }
  for (const r of routesThrough(arch, focus) ?? []) {
    nodes.add(ids.connection(r))
    nodes.add(r.service)
    nodes.add(ids.port(r.service, r.identity))
    nodes.add(r.source)
    if (r.identity === 'app') nodes.add(ids.identity('app'))
    if (r.service === ids.service('functions') && !handler) {
      const item = arch.sources.find((s) => s.id === r.source)
      if (!item) continue
      for (const fn of arch.functions?.functions ?? []) {
        if (callsSource(fn, item)) {
          nodes.add(ids.fn(fn))
          if (fn.secrets.length) nodes.add(ids.service('secrets'))
        }
      }
    }
  }
  if (focus === ids.service('functions') || focus === ids.service('secrets')) {
    for (const fn of arch.functions?.functions ?? []) {
      if (focus === ids.service('functions') || fn.secrets.length) nodes.add(ids.fn(fn))
    }
  }
  if (website) {
    const site = ids.service('website')
    for (const part of usedParts(arch)) {
      if (focus !== site && !(nodes.has(part) && usesLit(arch, part, nodes))) continue
      nodes.add(part)
      nodes.add(ids.wire(part))
      nodes.add(site)
    }
  }
  if (nodes.has(entryService(arch))) {
    nodes.add(ids.people)
    nodes.add(ids.entry)
  }
  return nodes
}

export function nodeTitle(arch: AppArchitecture, id: string): string {
  const t = translator('blueprint')
  if (id === ids.people) return t('view.people.title')
  if (id === ids.entry) return `${t('view.people.title')} → ${nodeTitle(arch, entryService(arch))}`
  if (id === ids.identity('app')) return t('identity.app')
  const feed = feedOf(arch, id)
  if (feed) return feedTitle(arch.lineage!, feed)
  return (
    flowNode(arch, id)?.name ??
    arch.services.find((s) => s.id === id)?.title ??
    arch.sources.find((s) => s.id === id)?.title ??
    arch.functions?.functions.find((f) => ids.fn(f) === id)?.name ??
    arch.name
  )
}
