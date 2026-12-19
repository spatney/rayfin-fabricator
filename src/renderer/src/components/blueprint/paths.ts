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
  type SourceNode
} from '../../model/architecture'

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

export function entryService(arch: AppArchitecture): string {
  return ids.service(arch.config.hosting.enabled ? 'website' : 'signin')
}

/** IDs shared by the canvas, lens lists, search, and keyboard selection. */
export function pathNodes(arch: AppArchitecture, focus: string): Set<string> {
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
  return (
    arch.services.find((s) => s.id === id)?.title ??
    arch.sources.find((s) => s.id === id)?.title ??
    arch.functions?.functions.find((f) => ids.fn(f) === id)?.name ??
    arch.name
  )
}
