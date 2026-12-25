/**
 * How supporting items read in the interface: a model's summary and sources,
 * a notebook's, what changes, and the checks and problems Fabricator found.
 * Shared by the review card in the chat and Blueprint's Supporting items view.
 */
import type {
  SupportingChange,
  SupportingCheck,
  SupportingFabricState,
  SupportingListedItem,
  SupportingListedWritten,
  SupportingNotebook,
  SupportingNotebookSource,
  SupportingProblem,
  SupportingSource,
  SupportingSummary
} from '@shared/ipc'
import { formatList, formatLocale, translator } from '../../i18n'
import { formatBytes } from '../blueprint/localData'
import { isItemId } from '../../model/itemId'
import { ago, fullDate } from '../gallery/model'

const tr = (): ReturnType<typeof translator<'supporting'>> => translator('supporting')

/** A translation that falls back to `fallback` when the catalog has no `key`. */
function known(key: string, values: Record<string, unknown>, fallback: () => string): string {
  const text = tr()(key as 'check.other', values as { code: string })
  return text === key || !text ? fallback() : text
}

/** "Semantic model". */
export function itemTypeLabel(type: string): string {
  return known(`itemType.${type}`, {}, () => type)
}

/** The icon Blueprint gives a type of item: a semantic model's, a lakehouse's or a notebook's. */
export function itemIcon(type: string): string {
  if (type === 'Lakehouse') return 'folder-library'
  if (type === 'Notebook') return 'notebook'
  return 'graph'
}

/** How something about an item stands, in a few words. */
export interface ItemState {
  text: string
  tone: 'ok' | 'warn' | 'danger' | 'accent' | 'idle'
  /** When it happened, for the exact time on hover. */
  at?: string
}

/** What hovering over it says: all of it, and exactly when. */
export function stateTitle({ text, at }: ItemState): string {
  return [text, fullDate(at)].filter(Boolean).join(' · ')
}

/** Where an item stands: "In Fabric", "Changes not applied"… */
export function itemStatus(item: SupportingListedItem, fabric?: SupportingFabricState): ItemState {
  const t = tr()
  if (fabric?.exists === false) return { text: t('view.status.notInFabric'), tone: 'danger' }
  const tone =
    item.status === 'unreadable'
      ? 'danger'
      : fabric?.drift || item.status === 'changed' || item.status === 'removed'
        ? 'warn'
        : item.status === 'applied'
          ? 'ok'
          : 'idle'
  const text = fabric?.drift
    ? t('view.status.drift')
    : item.status
      ? t(`view.status.${item.status}`)
      : ''
  return { text, tone }
}

/** How a model's latest refresh went, when Fabric says. */
export function refreshState(fabric?: SupportingFabricState): ItemState | null {
  const t = tr()
  const at = fabric?.refreshedAt
  const when = ago(at) ?? ''
  switch (fabric?.refresh) {
    case 'succeeded':
      return { text: t('view.refresh.succeeded', { when }), tone: 'ok', at }
    case 'failed':
      return { text: t('view.refresh.failed', { when }), tone: 'danger', at }
    case 'running':
      return { text: t('view.refresh.running'), tone: 'accent' }
    case 'cancelled':
      return { text: t('view.refresh.cancelled'), tone: 'warn' }
    default:
      return null
  }
}

/**
 * How a notebook's latest run went, when Fabric says; else when the one that
 * left its tables did (`recorded`), as Fabricator saw it.
 */
export function runState(fabric?: SupportingFabricState, recorded?: string): ItemState | null {
  const t = tr()
  const at = fabric?.ranAt
  const when = ago(at) ?? ''
  switch (fabric?.run) {
    case 'succeeded':
      return { text: t('view.run.succeeded', { when }), tone: 'ok', at }
    case 'failed':
      return { text: t('view.run.failed', { when }), tone: 'danger', at }
    case 'running':
    case 'notStarted':
      return { text: t('view.run.running'), tone: 'accent' }
    case 'cancelled':
    case 'deduped':
      return { text: t('view.run.cancelled'), tone: 'warn' }
    default:
      if (recorded) return { text: t('view.run.succeeded', { when: ago(recorded) ?? '' }), tone: 'ok', at: recorded }
      return fabric?.run === 'never' ? { text: t('view.run.never'), tone: 'idle' } : null
  }
}

/** When a notebook last did its work: `recorded` as Fabricator saw it, or a later run Fabric knows of. */
export function lastRun(fabric?: SupportingFabricState, recorded?: string): string | undefined {
  const ran = fabric?.run === 'succeeded' ? fabric.ranAt : undefined
  if (!ran || !recorded) return ran ?? recorded
  return Date.parse(ran) > Date.parse(recorded) ? ran : recorded
}

/** When a table a notebook left was last written, which a schedule in Fabric may have done since Fabricator ran it. */
export function lastWritten(
  table: SupportingListedWritten,
  items: SupportingListedItem[],
  states?: ReadonlyMap<string, SupportingFabricState> | null
): string | undefined {
  const name = table.notebook.toLowerCase()
  const key = items.find((item) => item.type === 'Notebook' && item.name.toLowerCase() === name)?.key
  return lastRun(key ? states?.get(key) : undefined, table.writtenAt)
}

/** The file that defines an item, from the app's root. */
export function definitionFile(item: Pick<SupportingListedItem, 'type' | 'folder'>): string {
  const file =
    item.type === 'Lakehouse'
      ? 'tables.json'
      : item.type === 'Notebook'
        ? 'notebook-content.py'
        : 'definition/model.tmdl'
  return `supporting-items/${item.folder}/${file}`
}

/** "3 cells, 1 in Spark SQL". */
export function cellsLine(notebook: SupportingNotebook): string {
  const t = tr()
  const cells = t('notebook.cells', { count: notebook.cells })
  return notebook.sqlCells > 0 ? `${cells}, ${t('notebook.sqlCells', { count: notebook.sqlCells })}` : cells
}

/** "Runs on the Sales lakehouse · 3 cells, 1 in Spark SQL". */
export function notebookLine(notebook: SupportingNotebook): string {
  return [tr()('notebook.runsOn', { lakehouse: notebook.lakehouse }), cellsLine(notebook)].join(' · ')
}

/** "Key Vault secret db-password (kv-sales)", or what it is when the code doesn't say. */
export function notebookSourceText(source: SupportingNotebookSource): string {
  const detail =
    source.kind === 'token'
      ? known(`notebook.audience.${source.detail}`, {}, () => source.detail)
      : source.kind === 'lakehouse' && isItemId(source.detail.split(' ')[0])
        ? ''
        : source.detail
  if (!detail) return known(`notebook.sourceAny.${source.kind}`, {}, () => source.kind)
  return known(`notebook.source.${source.kind}`, { detail }, () => `${source.kind} ${detail}`)
}

/** The icon of something a notebook reaches outside the app. */
export function notebookSourceIcon(kind: string): string {
  switch (kind) {
    case 'secret':
      return 'key'
    case 'connection':
      return 'plug'
    case 'token':
      return 'account'
    case 'database':
      return 'database'
    case 'storage':
      return 'archive'
    case 'lakehouse':
      return itemIcon('Lakehouse')
    default:
      return 'globe'
  }
}

/** The tables a notebook writes or deletes; `more` when there are others that its code names only as it runs. */
export const tablesText = (tables: string[] = [], more?: boolean): string =>
  formatList(more ? [...tables, tr()('notebook.moreTables')] : tables)

/** The tables a run wrote: "sales_by_month (24 rows) and orders_clean". */
export function writtenText(written: { name: string; rows?: number }[]): string {
  const t = tr()
  return formatList(
    written.map((w) =>
      w.rows === undefined
        ? w.name
        : `${w.name} (${t('table.rows', { count: w.rows, rows: w.rows.toLocaleString(formatLocale()) })})`
    )
  )
}

/** A table's data at a glance: "orders.csv · 2.1 MB · 12,345 rows", or a folder's file count. */
export function tableLine(table: {
  source: string
  bytes: number
  rows?: number
  files?: number
}): string {
  const t = tr()
  const leaf = table.source.split('/').filter(Boolean).pop() ?? table.source
  const parts = [
    (table.files ?? 1) > 1 ? t('table.files', { name: leaf, count: table.files }) : leaf,
    formatBytes(table.bytes)
  ]
  if (table.rows !== undefined) {
    const rows = table.rows.toLocaleString(formatLocale())
    parts.push(t('table.rows', { count: table.rows, rows }))
  }
  return parts.join(' · ')
}

/** "4 tables · 23 columns · 12 measures · 3 relationships". */
export function countsLine(summary: SupportingSummary): string {
  const t = tr()
  return [
    t('counts.tables', { count: summary.tables }),
    t('counts.columns', { count: summary.columns }),
    t('counts.measures', { count: summary.measures }),
    ...(summary.relationships > 0
      ? [t('counts.relationships', { count: summary.relationships })]
      : [])
  ].join(' · ')
}

/** "Snowflake (xy12345.snowflakecomputing.com · COMPUTE_WH)", values entered in the model, or the app's lakehouse. */
export function sourceLabel(source: SupportingSource): string {
  if (source.function === '#table') return tr()('enteredData')
  if (source.item) return tr()('lakehouseSource', { name: source.item })
  // A OneLake address says nothing more to the user than its kind.
  if (/onelake\./i.test(source.args[0] ?? '')) return source.kind
  const detail = source.local
    ? tr()('localSource')
    : source.args.filter(Boolean).slice(0, 2).join(' · ')
  return detail ? `${source.kind} (${detail})` : source.kind
}

/** "Import from Snowflake (…)", or just the storage mode or the sources. */
export function storageLine(summary: SupportingSummary): string {
  const storage = summary.storage
    ? known(`storage.${summary.storage}`, {}, () => summary.storage ?? '')
    : ''
  const sources = summary.sources.length
    ? tr()('fromSource', { source: formatList(summary.sources.map(sourceLabel)) })
    : ''
  return [storage, sources].filter(Boolean).join(' ')
}

/** "Changes the measure Sales[Total Revenue] (expression)". */
export function changeText(change: SupportingChange): string {
  const name =
    change.table && change.kind !== 'table' ? `${change.table}[${change.name}]` : change.name
  const text = known(`change.${change.op}.${change.kind}`, { name }, () => name)
  return change.op === 'changed' && change.fields.length
    ? `${text} ${tr()('change.fields', { fields: change.fields.join(', ') })}`
    : text
}

/** What a check found, in a sentence. */
export function checkText(check: SupportingCheck): string {
  const values = {
    table: check.table ?? '',
    column: check.column ?? '',
    detail: check.detail ?? '',
    code: check.code
  }
  return known(`check.${check.code}`, values, () => tr()('check.other', values))
}

/** What stops an item from being applied, in a sentence. */
export function problemText(problem: SupportingProblem): string {
  const values = {
    file: problem.file ?? '',
    line: problem.line ?? '',
    table: problem.table ?? '',
    column: problem.column ?? '',
    detail: problem.detail ?? '',
    code: problem.code
  }
  return known(`problem.${problem.code}`, values, () => tr()('problem.other', values)).trim()
}
