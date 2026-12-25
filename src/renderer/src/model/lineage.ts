/**
 * Where an app's data comes from, for Blueprint's Architecture view: the
 * supporting items behind the sources it connects to (its semantic models, the
 * lakehouses they read and the notebooks that fill those), and the systems the
 * data starts in. Worked out from `supporting-items/` as Fabricator lists it, so
 * it needs no sign-in, and it holds names, hosts and tables, never a secret.
 */
import type {
  SupportingItemsView,
  SupportingListedItem,
  SupportingNotebook,
  SupportingSource,
  SupportingWorkspace
} from '@shared/ipc'
import { translator } from '../i18n'
import { classifyHost, type AppArchitecture } from './architecture'
import { isItemId } from './itemId'

export type FlowKind = 'model' | 'endpoint' | 'lakehouse' | 'notebook' | 'origin'

/** Something the app's data passes through, or starts in. */
export interface FlowNode {
  /** The app's source when it connects to it, else `sup:<folder>`, or `org:…` for where data starts. */
  id: string
  kind: FlowKind
  name: string
  /** The app connects to it. */
  used: boolean
  /** The supporting item it is; an endpoint's is its lakehouse. */
  item?: SupportingListedItem
  /** For a notebook: when the latest run Fabricator saw left its tables, and which it left, named as its code does. */
  ranAt?: string
  left?: string[]
  origin?: Origin
}

/** A system outside the app's supporting items that they read. */
export interface Origin {
  kind:
    'web' | 'database' | 'storage' | 'fabric' | 'lakehouse' | 'connection' | 'computer' | 'files'
  icon: string
  /** Where it's reached: hosts, servers, buckets, paths, or a lakehouse's workspace. */
  addresses: string[]
  /** What's read there, when the files say: databases, or the files loaded. */
  parts: string[]
}

/** How data gets from one to the other. */
export type FeedHow =
  | 'directLake'
  | 'import'
  | 'directQuery'
  | 'mixed'
  | 'endpoint'
  | 'writes'
  | 'reads'
  | 'readsAndWrites'
  | 'files'
  | 'code'

/** Data going from one to another. */
export interface Feed {
  /** `feed:<from>><to>`. */
  id: string
  from: string
  to: string
  how: FeedHow
  /** The tables it writes or loads, or for `reads` those it reads, as far as the files say. */
  tables: string[]
  /** It writes others too, which its code names only as it runs. */
  more?: boolean
  /** The tables a notebook that also writes reads. */
  reads?: string[]
  /** One end isn't in Fabric yet, so nothing goes through. */
  planned: boolean
}

export interface Lineage {
  /** The workspace the app's supporting items are in, or go to. */
  workspace?: SupportingWorkspace
  nodes: FlowNode[]
  feeds: Feed[]
}

/** It isn't in Fabric yet, whether it waits for approval or can't be applied as it is. */
export const isPlanned = (item?: SupportingListedItem): boolean => Boolean(item && !item.itemId)

export const itemNodeId = (folder: string): string => `sup:${folder}`
export const isFeed = (id: string): boolean => id.startsWith('feed:')

/** A notebook both reads and writes its lakehouse: data goes both ways. */
export const bothWays = (feed: Feed): boolean => feed.how === 'readsAndWrites'

/** How far from the app each kind is drawn: its sources, their lakehouses, what fills those, where data starts. */
export const STAGE: Record<FlowKind, number> = {
  model: 0,
  endpoint: 0,
  lakehouse: 1,
  notebook: 2,
  origin: 3
}

/* ------------------------------ where data starts ------------------------------ */

type OriginNode = { key: string; name: string; origin: Origin }

/** Database engines as a JDBC address names them. */
const ENGINES: Record<string, string> = {
  sqlserver: 'SQL Server',
  postgresql: 'PostgreSQL',
  mysql: 'MySQL',
  mariadb: 'MariaDB',
  oracle: 'Oracle',
  snowflake: 'Snowflake',
  redshift: 'Amazon Redshift',
  databricks: 'Databricks',
  db2: 'Db2'
}

const hasSuffix = (host: string, suffix: string): boolean =>
  host === suffix || host.endsWith(`.${suffix}`)

/** A web address the data is read from, named after who runs it. */
function webOrigin(host: string): OriginNode {
  const at = host.toLowerCase()
  const service = classifyHost(at)
  return {
    key: service?.key ?? `web:${at}`,
    name: service?.label ?? at,
    origin: { kind: 'web', icon: service?.icon ?? 'globe', addresses: [at], parts: [] }
  }
}

function databaseOrigin(server: string, engine: string | undefined, database?: string): OriginNode {
  const at = server.toLowerCase()
  const name = hasSuffix(at, 'snowflakecomputing.com')
    ? 'Snowflake'
    : hasSuffix(at, 'postgres.database.azure.com')
      ? 'PostgreSQL'
      : (/\.(windows\.net|azure\.com|fabric\.microsoft\.com)$/.test(at) &&
          classifyHost(at)?.label) ||
        engine ||
        at
  return {
    key: `db:${at || name.toLowerCase()}`,
    name,
    origin: {
      kind: hasSuffix(at, 'fabric.microsoft.com') ? 'fabric' : 'database',
      icon: 'database',
      addresses: at ? [at] : [],
      parts: database ? [database] : []
    }
  }
}

function storageOrigin(detail: string): OriginNode {
  const at = detail.toLowerCase()
  const name =
    /^s3a?:/.test(at) || hasSuffix(at, 'amazonaws.com')
      ? 'Amazon S3'
      : /^gs:/.test(at) || hasSuffix(at, 'googleapis.com')
        ? 'Google Cloud Storage'
        : (classifyHost(at)?.label ?? at)
  return {
    key: `st:${at}`,
    name,
    origin: { kind: 'storage', icon: 'cloud', addresses: [detail], parts: [] }
  }
}

const same = (a: string | undefined, b: string | undefined): boolean =>
  a?.toLowerCase() === b?.toLowerCase()

/** What a notebook's code reads from outside. A Fabric connection stands for a system only when no address does. */
function notebookOrigins(notebook: SupportingNotebook): OriginNode[] {
  const sources = notebook.sources ?? []
  const found = sources.flatMap(({ kind, detail, written }): OriginNode[] => {
    if (!detail) return []
    if (kind === 'web') return [webOrigin(detail)]
    if (kind === 'storage') return [storageOrigin(detail)]
    // `sql.contoso.com (sqlserver)`, `Bronze (Contoso Data)`.
    const [, name = detail, of] = /^(.*?)(?:\s*\(([^)]*)\))?$/.exec(detail) ?? []
    if (kind === 'database') return [databaseOrigin(name, of && (ENGINES[of] ?? of))]
    if (kind !== 'lakehouse' || written) return []
    return [
      {
        key: `lh:${detail.toLowerCase()}`,
        name: isItemId(name) ? translator('supporting')('notebook.sourceAny.lakehouse') : name,
        origin: {
          kind: 'lakehouse',
          icon: 'folder-library',
          addresses: of && !isItemId(of) ? [of] : [],
          parts: []
        }
      }
    ]
  })
  if (found.length) return found
  return sources
    .filter((s) => s.kind === 'connection' && s.detail)
    .map(({ detail }) => ({
      key: `cn:${detail.toLowerCase()}`,
      name: translator('blueprint')('flow.connection'),
      origin: { kind: 'connection', icon: 'plug', addresses: [detail], parts: [] }
    }))
}

/** What a model reads outside the app's lakehouses; nothing for data entered in the model. */
function modelOrigin(source: SupportingSource): OriginNode | null {
  if (source.item || source.function === '#table') return null
  const [first = '', second] = source.args
  if (source.local) {
    const leaf = first.split(/[\\/]/).filter(Boolean).pop()
    return {
      key: `pc:${first.toLowerCase() || source.kind.toLowerCase()}`,
      name: leaf ?? source.kind,
      origin: { kind: 'computer', icon: 'file', addresses: first ? [first] : [], parts: [] }
    }
  }
  // Other connectors' second value isn't a database: Snowflake's is the warehouse that runs its queries.
  const database = /\.Database$/.test(source.function) ? second : undefined
  if (/^Fabric /.test(source.kind)) {
    // A OneLake address says nothing more to people than its kind.
    const named = /onelake\./i.test(first) ? '' : first
    return {
      key: `fb:${source.kind.toLowerCase()}:${first.toLowerCase()}`,
      name: source.kind,
      origin: {
        kind: 'fabric',
        icon: 'database',
        addresses: named ? [named] : [],
        parts: database ? [database] : []
      }
    }
  }
  const host = /^https?:\/\/([^/?#:]+)/i.exec(first)?.[1]
  if (host) {
    const web = webOrigin(host)
    return source.kind === 'SharePoint' ? { ...web, name: source.kind } : web
  }
  // An unnamed kind is best known by its connector: `Salesforce.Data`.
  const kind = source.kind === 'Other' ? source.function.split('.')[0] : source.kind
  return databaseOrigin(first, kind, database)
}

/* ------------------------------ the flow ------------------------------ */

const modes: readonly string[] = ['directLake', 'import', 'directQuery'] satisfies FeedHow[]
/** Each name once, however it's capitalized. */
export const unique = (values: string[]): string[] => {
  const seen = new Set<string>()
  return values.filter((v) => !seen.has(v.toLowerCase()) && seen.add(v.toLowerCase()))
}

/** When the latest run Fabricator saw of a notebook left its tables. */
export function recordedRun(
  notebook: SupportingListedItem,
  items: SupportingListedItem[]
): string | undefined {
  const name = notebook.name.toLowerCase()
  return items
    .flatMap((item) => item.written ?? [])
    .filter((table) => table.notebook.toLowerCase() === name)
    .map((table) => table.writtenAt)
    .sort((a, b) => Date.parse(a) - Date.parse(b))
    .pop()
}

/**
 * The tables in `lake` among the ones a notebook's code names: `orders` is in
 * the lakehouse it runs on (`own`), and `Bronze.orders` in another of the app's.
 */
function tablesIn(names: string[] | undefined, lake: string, own: boolean): string[] {
  return (names ?? []).flatMap((name) => {
    const dot = name.lastIndexOf('.')
    const here = dot < 0 ? own : same(name.slice(0, dot), lake)
    return here ? [name.slice(dot + 1)] : []
  })
}

/** What's behind the app's sources, from its supporting items; undefined when it has none, or can't tell which are in Fabric. */
export function lineageOf(arch: AppArchitecture, view: SupportingItemsView): Lineage | undefined {
  const { items } = view
  if (!items.length || view.error) return undefined
  const nodes = new Map<string, FlowNode>()
  const feeds = new Map<string, Feed>()
  const connected = new Map(
    arch.sources.flatMap((s) => (s.itemId ? [[s.itemId.toLowerCase(), s.id]] : []))
  )
  const connectedTo = (item: SupportingListedItem): string | undefined =>
    item.itemId ? connected.get(item.itemId.toLowerCase()) : undefined
  const ofType = (type: string): SupportingListedItem[] => items.filter((i) => i.type === type)
  const lakes = new Map(ofType('Lakehouse').map((i) => [i.name.toLowerCase(), i]))

  const feed = (
    from: string,
    to: string,
    how: FeedHow,
    tables: string[] = [],
    reads?: string[],
    more?: boolean
  ): void => {
    const id = `feed:${from}>${to}`
    if (feeds.has(id)) return
    const waits = (node: string): boolean => isPlanned(nodes.get(node)?.item)
    feeds.set(id, {
      id,
      from,
      to,
      how,
      tables,
      ...(more ? { more } : {}),
      ...(reads?.length ? { reads } : {}),
      planned: waits(from) || waits(to)
    })
  }
  const start = (found: OriginNode, to: string, how: FeedHow, tables?: string[]): void => {
    const id = `org:${found.key}`
    const known = nodes.get(id)?.origin
    if (known) {
      known.addresses = unique([...known.addresses, ...found.origin.addresses])
      known.parts = unique([...known.parts, ...found.origin.parts])
    } else {
      nodes.set(id, { id, kind: 'origin', name: found.name, used: false, origin: found.origin })
    }
    feed(id, to, how, tables)
  }

  for (const item of ofType('Lakehouse')) {
    const id = itemNodeId(item.folder)
    nodes.set(id, { id, kind: 'lakehouse', name: item.name, used: false, item })
    const source = connectedTo(item)
    if (source) {
      // The app reads a lakehouse through its SQL endpoint, an item of its own in Fabric.
      nodes.set(source, { id: source, kind: 'endpoint', name: item.name, used: true, item })
      feed(id, source, 'endpoint')
    }
    const loaded = item.tables ?? []
    if (loaded.length) {
      const files = unique(
        loaded.map((table) => table.source.split('/').filter(Boolean).pop() ?? table.source)
      )
      start(
        {
          key: `files:${item.folder}`,
          name: translator('blueprint')('flow.files', { count: files.length }),
          origin: { kind: 'files', icon: 'files', addresses: [], parts: files }
        },
        id,
        'files',
        loaded.map((table) => table.name)
      )
    }
  }

  for (const item of ofType('SemanticModel')) {
    const source = connectedTo(item)
    const id = source ?? itemNodeId(item.folder)
    nodes.set(id, { id, kind: 'model', name: item.name, used: Boolean(source), item })
    const storage = item.summary?.storage ?? ''
    const how = (modes.includes(storage) ? storage : 'mixed') as FeedHow
    for (const read of item.summary?.sources ?? []) {
      const lake = read.item ? lakes.get(read.item.toLowerCase()) : undefined
      const origin = lake ? null : modelOrigin(read)
      if (lake) feed(itemNodeId(lake.folder), id, how)
      else if (origin) start(origin, id, how)
    }
  }

  for (const item of ofType('Notebook')) {
    const id = itemNodeId(item.folder)
    const ranAt = recordedRun(item, items)
    const code = item.notebook
    const isOwn = (lake: SupportingListedItem): boolean => same(code?.lakehouse ?? '', lake.name)
    const leftIn = (lake: SupportingListedItem): string[] =>
      (lake.written ?? []).filter((w) => same(w.notebook, item.name)).map((w) => w.name)
    // Its runs say which tables they left; its code, only when it names them.
    const left = [...lakes.values()].flatMap((lake) =>
      leftIn(lake).map((name) => (isOwn(lake) ? name : `${lake.name}.${name}`))
    )
    nodes.set(id, { id, kind: 'notebook', name: item.name, used: false, item, ranAt, left })
    // It writes to the lakehouse it runs on, unless its code says it writes elsewhere, or only deletes.
    const elsewhere = Boolean(
      !code?.writesMore &&
      (code?.writes?.length ||
        code?.deletes?.length ||
        code?.deletesMore ||
        code?.sources?.some((s) => s.written))
    )
    for (const lake of lakes.values()) {
      const runsOn = isOwn(lake)
      const tables = unique([...tablesIn(code?.writes, lake.name, runsOn), ...leftIn(lake)])
      const more = runsOn && code?.writesMore && !left.length
      const reads = tablesIn(code?.reads, lake.name, runsOn)
      const lakeId = itemNodeId(lake.folder)
      if (!tables.length && !more && reads.length) feed(lakeId, id, 'reads', reads)
      else if (tables.length || (runsOn && !elsewhere))
        feed(id, lakeId, reads.length ? 'readsAndWrites' : 'writes', tables, reads, more)
    }
    for (const origin of code ? notebookOrigins(code) : []) start(origin, id, 'code')
  }

  return {
    workspace: view.workspace ?? view.target,
    nodes: [...nodes.values()],
    feeds: [...feeds.values()]
  }
}

/** The app with its supporting items: its sources that are ones of them marked, and what's behind them. */
export function withSupportingItems(
  arch: AppArchitecture,
  view: SupportingItemsView | null
): AppArchitecture {
  const lineage = view && lineageOf(arch, view)
  if (!lineage) return arch
  const items = new Map(lineage.nodes.flatMap((n) => (n.used && n.item ? [[n.id, n.item]] : [])))
  return {
    ...arch,
    lineage,
    sources: arch.sources.map((src) => {
      const item = items.get(src.id)
      return item ? { ...src, title: item.name, supporting: { folder: item.folder } } : src
    })
  }
}

/** Data going one way, and the tables it's in when the files say. */
interface Arc {
  feed: string
  from: string
  to: string
  tables?: string[]
}

const arcsOf = (flow: Lineage): Arc[] =>
  flow.feeds.flatMap((f) => [
    { feed: f.id, from: f.from, to: f.to, tables: f.more ? undefined : f.tables },
    ...(bothWays(f) ? [{ feed: f.id, from: f.to, to: f.from, tables: f.reads }] : [])
  ])

/**
 * Everything a node's (or a feed's) data comes from, and everything it reaches,
 * itself included, the nearest first. Through a lakehouse it follows the tables:
 * a notebook that reads `orders` isn't fed by the one that writes `rates`, when
 * the code of both names them.
 */
export function flowThrough(flow: Lineage, start: string): { up: Set<string>; down: Set<string> } {
  const arcs = arcsOf(flow)
  const own = arcs.find((arc) => arc.feed === start)
  const holds = new Set(flow.nodes.flatMap((n) => (n.kind === 'lakehouse' ? [n.id] : [])))
  const related = (a?: string[], b?: string[]): boolean =>
    !a?.length || !b?.length || a.some((x) => b.some((y) => y.toLowerCase() === x.toLowerCase()))
  const walk = (up: boolean): Set<string> => {
    const seen = new Set([start])
    const done = new Set<string>()
    const step = (arc: Arc): { at: string; tables?: string[] } => {
      const at = up ? arc.from : arc.to
      return { at, tables: holds.has(at) ? arc.tables : undefined }
    }
    const queue = [own ? step(own) : { at: start }]
    for (const { at, tables } of queue) {
      const key = `${at}|${tables ?? ''}`
      if (done.has(key)) continue
      done.add(key)
      seen.add(at)
      for (const arc of arcs) {
        if ((up ? arc.to : arc.from) !== at || !related(tables, arc.tables)) continue
        seen.add(arc.feed)
        queue.push(step(arc))
      }
    }
    return seen
  }
  return { up: walk(true), down: walk(false) }
}

/** The nodes one step from `id`, either way. */
export function neighbours(flow: Lineage, id: string): string[] {
  return flow.feeds.flatMap((f) => (f.from === id ? [f.to] : f.to === id ? [f.from] : []))
}

/* ------------------------------ drawing it ------------------------------ */

/** A place in a column: a node, or room for a line that passes the column by. */
export interface FlowCell {
  id: string
  node?: FlowNode
}

export interface FlowColumn {
  cells: FlowCell[]
  /** Where a column shorter than its row goes: beside what it's connected to. */
  align: 'start' | 'center' | 'end'
}

/** The nodes that are connected to each other, by column, from the app outwards. */
export type FlowRow = FlowColumn[]

/** A feed's line, from its end closer to the app outwards. */
export interface FlowLine {
  feed: Feed
  near: string
  far: string
  /** The places it passes through, when it's longer than one column. */
  lanes: string[]
}

export interface FlowLayout {
  /** The stage each column holds; stages nothing is in have none. */
  stages: number[]
  rows: FlowRow[]
  lines: FlowLine[]
}

/**
 * Lay the flow out in columns, one row for each set of nodes connected to each
 * other, so that a pipeline reads as one line. `order` is the app's sources in
 * the order its own lines leave it. A line that skips a column gets a lane there
 * rather than crossing its cards, and each column is ordered after the one before
 * it, which keeps lines from crossing.
 */
export function layoutFlow(flow: Lineage, order: string[] = []): FlowLayout {
  const byId = new Map(flow.nodes.map((n) => [n.id, n]))
  const stages = [...new Set(flow.nodes.map((n) => STAGE[n.kind]))].sort((a, b) => a - b)
  const columnOf = (id: string): number => stages.indexOf(STAGE[byId.get(id)!.kind])
  const rank = (n: FlowNode): number => (order.includes(n.id) ? order.indexOf(n.id) : order.length)
  // Notebooks that work on each other's tables go in the order they'd run.
  const notebooks = flow.nodes.filter((n) => n.kind === 'notebook')
  const depth = new Map(
    notebooks.map((n) => {
      const { up } = flowThrough(flow, n.id)
      return [n.id, notebooks.filter((other) => up.has(other.id)).length]
    })
  )
  const before = (a: FlowNode, b: FlowNode): number =>
    rank(a) - rank(b) ||
    STAGE[a.kind] - STAGE[b.kind] ||
    (depth.get(a.id) ?? 0) - (depth.get(b.id) ?? 0) ||
    a.name.localeCompare(b.name)
  const sorted = [...flow.nodes].sort(before)

  const lines: FlowLine[] = []
  const rows: FlowRow[] = []
  const placed = new Set<string>()
  for (const first of sorted) {
    if (placed.has(first.id)) continue
    // Everything connected to it, either way.
    const together = new Set([first.id])
    for (const id of together) {
      for (const f of flow.feeds) {
        if (f.from === id) together.add(f.to)
        if (f.to === id) together.add(f.from)
      }
    }
    const row: FlowRow = stages.map(() => ({ cells: [], align: 'center' }))
    // What each place is next to, one column closer to the app.
    const inner = new Map<string, string[]>()
    const link = (outer: string, to: string): void =>
      void inner.set(outer, [...(inner.get(outer) ?? []), to])
    for (const node of sorted) {
      if (!together.has(node.id)) continue
      placed.add(node.id)
      row[columnOf(node.id)].cells.push({ id: node.id, node })
    }
    for (const feed of flow.feeds) {
      if (!together.has(feed.from)) continue
      const [near, far] =
        columnOf(feed.from) < columnOf(feed.to) ? [feed.from, feed.to] : [feed.to, feed.from]
      let last = near
      const lanes: string[] = []
      for (let column = columnOf(near) + 1; column < columnOf(far); column++) {
        const lane = `lane:${column}:${feed.id}`
        row[column].cells.push({ id: lane })
        lanes.push(lane)
        link(lane, last)
        last = lane
      }
      lines.push({ feed, near, far, lanes })
      link(far, last)
    }
    for (let column = 1; column < row.length; column++) {
      const previous = row[column - 1].cells
      const { cells } = row[column]
      const place = (cell: FlowCell): number => {
        const at = (inner.get(cell.id) ?? []).flatMap((id) => {
          const index = previous.findIndex((c) => c.id === id)
          return index < 0 ? [] : [(index + 0.5) / previous.length]
        })
        return at.length ? at.reduce((sum, v) => sum + v, 0) / at.length : 0.5
      }
      const places = new Map(cells.map((cell) => [cell.id, place(cell)]))
      cells.sort((a, b) => places.get(a.id)! - places.get(b.id)!)
      const cards = cells.filter((cell) => cell.node)
      const middle = cards.reduce((sum, cell) => sum + places.get(cell.id)!, 0) / cards.length
      if (cards.length < previous.filter((cell) => cell.node).length) {
        row[column].align = middle < 0.35 ? 'start' : middle > 0.65 ? 'end' : 'center'
      }
    }
    rows.push(row)
  }
  return { stages, rows, lines }
}
