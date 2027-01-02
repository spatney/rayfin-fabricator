import type {
  ChatDataRef,
  DataUse,
  FabricDataItemType,
  FabricWorkspace,
  WorkspaceDataItem
} from '@shared/ipc'
import type { WorkspaceUse } from './fabric'
import { translator } from './i18n'
import { parseRayfinConfig } from './model/architecture'
import { readFunctionSources, readProjectTree } from './model/functionSources'

/** A kind of Fabric item an app can add: data a Rayfin connector reads, or a data agent. */
export type DataKind = 'semanticmodel' | 'warehouse' | 'sqldatabase' | 'lakehouse' | 'dataagent'

export interface DataKindInfo {
  kind: DataKind
  /** Fabric's item type. */
  itemType: FabricDataItemType
  /** The Rayfin connector type that reads it; empty for a data agent, which a function calls. */
  connector: string
  label: string
  plural: string
  /** Codicon name. */
  icon: string
  /** What the app can do with it. */
  hint: string
}

/** A kind of data, with its words read in the language shown when they're read. */
function dataKind(
  kind: DataKind,
  itemType: FabricDataItemType,
  connector: string,
  icon: string
): DataKindInfo {
  return {
    kind,
    itemType,
    connector,
    get label() {
      return translator('publish')(`dataKinds.${kind}.label`)
    },
    get plural() {
      return translator('publish')(`dataKinds.${kind}.plural`)
    },
    icon,
    get hint() {
      return translator('publish')(`dataKinds.${kind}.hint`)
    }
  }
}

/** The Fabric items Add data and AI offers: the data `rayfin connector types` lists
 *  in Rayfin 2.x (KQL databases aren't offered: their Eventhouse connectors, which
 *  Rayfin adds since 2.2, run only on Fabric), and data agents, which the app calls
 *  through a function. */
export const DATA_KINDS: readonly DataKindInfo[] = [
  dataKind('semanticmodel', 'SemanticModel', 'fabric-semanticmodel', 'graph'),
  dataKind('warehouse', 'Warehouse', 'fabric-warehouse', 'server'),
  dataKind('sqldatabase', 'SQLDatabase', 'fabric-sqldatabase', 'database'),
  dataKind('lakehouse', 'Lakehouse', 'fabric-sqlanalytics', 'layers'),
  dataKind('dataagent', 'DataAgent', '', 'hubot')
]

export function kindOfItem(itemType: string): DataKindInfo | undefined {
  return DATA_KINDS.find((k) => k.itemType === itemType)
}

/** One Fabric item picked in Add data and AI. */
export interface DataSource {
  workspaceId: string
  workspaceName: string
  item: WorkspaceDataItem
  /** A semantic model's uses: DAX queries, plain-language questions with Fabric IQ, or both. DAX when absent. */
  uses?: DataUse[]
}

/** How the app uses a picked item: a semantic model's chosen uses; none for other kinds. */
export function usesOf(source: Pick<DataSource, 'item' | 'uses'>): DataUse[] {
  if (kindOfItem(source.item.type)?.kind !== 'semanticmodel') return []
  const uses = (source.uses ?? []).filter((u) => u === 'dax' || u === 'questions')
  return uses.length > 0 ? [...new Set(uses)] : ['dax']
}

/** Whether a picked item is added as a Rayfin connector that reads it (a semantic model only for DAX). */
function viaConnector(source: DataSource): boolean {
  const kind = kindOfItem(source.item.type)?.kind
  if (!kind || kind === 'dataagent') return false
  return kind !== 'semanticmodel' || usesOf(source).includes('dax')
}

/** A name as one line of prose. */
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()

/** The `rayfin connector add` command for a source (the CLI derives its name). */
export function connectorAddCommand(source: DataSource): string {
  const kind = kindOfItem(source.item.type)
  return `npx rayfin connector add --type ${kind?.connector ?? 'fabric-semanticmodel'} --workspace-id ${source.workspaceId} --item-id ${source.item.id}`
}

/** "Semantic model "Sales" from the "Finance" workspace". */
function describe(source: DataSource): string {
  const kind = kindOfItem(source.item.type)
  const readOnly = kind?.kind === 'lakehouse' ? ' (read-only)' : ''
  // Copilot is told in English, whatever language the interface is in.
  const label = kind ? translator('publish')(`dataKinds.${kind.kind}.label`, { lng: 'en' }) : 'Item'
  return `${label} "${oneLine(source.item.name)}" from the "${oneLine(source.workspaceName)}" workspace${readOnly}`
}

/** What Copilot is told about the Fabric data a message carries: connect each one, and how. */
export function connectDataContext(all: readonly DataSource[]): string {
  const parts = [
    connectorsContext(all.filter(viaConnector)),
    fabricIqContext(all.filter((s) => usesOf(s).includes('questions'))),
    dataAgentsContext(all.filter((s) => kindOfItem(s.item.type)?.kind === 'dataagent'))
  ]
  return parts.filter(Boolean).join('\n\n')
}

/** How to connect data as Rayfin connectors. */
function connectorsContext(sources: readonly DataSource[]): string {
  if (sources.length === 0) return ''
  const kinds = new Set(sources.map((s) => kindOfItem(s.item.type)?.kind))
  const sql = ['warehouse', 'sqldatabase', 'lakehouse'].some((k) => kinds.has(k as DataKind))
  const lines = [
    `[Fabricator: the user added ${sources.length === 1 ? 'this Fabric data' : 'these Fabric data sources'} to the message. Connect ${sources.length === 1 ? 'it' : 'each one'} to the app as a Rayfin connector, then use ${sources.length === 1 ? 'it' : 'them'} for the request above.]`
  ]
  for (const source of sources) lines.push(`- ${describe(source)}:`, `  ${connectorAddCommand(source)}`)
  const steps = [`After ${sources.length === 1 ? 'the add' : 'each add'}, run the version-pinned npm install command it prints.`]
  if (sql) {
    steps.push(
      'For warehouse, SQL database and lakehouse connectors, generate the entity files from the connector’s metadata.json and replace its placeholder schema.ts (https://rayfin.ai/docs/connectors/entity-generation.md).'
    )
  }
  steps.push('Wire the connectors into the app (https://rayfin.ai/docs/connectors/client-setup.md).')
  if (kinds.has('semanticmodel')) {
    steps.push('In an app with a fabric.yaml, add semantic models with fabric-app-data instead (see the fabric-data skill).')
  }
  lines.push(steps.join(' '))
  return lines.join('\n')
}

/** The connector name the Fabric IQ connector is added as. */
export const FABRIC_IQ_CONNECTOR = 'fabriciq'

/** How to let the app answer plain-language questions about semantic models with Fabric IQ. */
function fabricIqContext(sources: readonly DataSource[]): string {
  if (sources.length === 0) return ''
  const one = sources.length === 1
  const lines = [
    `[Fabricator: the user wants the app to answer plain-language questions about ${one ? 'this semantic model' : 'these semantic models'} with Fabric IQ. Add the Fabric IQ connector, then use it for the request above.]`
  ]
  for (const source of sources) {
    lines.push(`- ${describe(source)}: ask with artifactId ${source.item.id}`)
  }
  lines.push(
    `  npx rayfin connector add --type fabriciqmcp --name ${FABRIC_IQ_CONNECTOR}`,
    'If the app already has a fabriciqmcp connector, use it instead of adding another. Run the version-pinned npm install command the add prints, keep its generated schema.ts, and register fabricIqMcp() in the runtime map of connectorsService under the same name. Ask with createFabricIqMcpConnectorClient(client.connectors.<name>).ask(artifactId, messages), keep each conversation\u2019s history, show progress and let people cancel. Every question runs as the signed-in user (https://rayfin.ai/docs/connectors/fabric-iq.md).'
  )
  return lines.join('\n')
}

/** A published data agent's MCP endpoint. */
export function dataAgentEndpoint(source: Pick<DataSource, 'workspaceId' | 'item'>): string {
  return `https://api.fabric.microsoft.com/v1/mcp/workspaces/${source.workspaceId}/dataagents/${source.item.id}/agent`
}

/** How to call Fabric data agents from the app. */
function dataAgentsContext(sources: readonly DataSource[]): string {
  if (sources.length === 0) return ''
  const one = sources.length === 1
  const lines = [
    `[Fabricator: the user added ${one ? 'this Fabric data agent' : 'these Fabric data agents'} to the message. Call ${one ? 'it' : 'each one'} from the app through a Rayfin function, then use ${one ? 'it' : 'them'} for the request above.]`
  ]
  for (const source of sources)
    lines.push(`- ${describe(source)}:`, `  ${dataAgentEndpoint(source)}`)
  lines.push(
    'Turn on Rayfin Functions first if the app doesn\u2019t have them (npx rayfin functions init, with services.functions.auth.type: application). Follow the fabric-data-agent skill when the app has it: the function declares AudienceType.Fabric on its RayfinContext and sends ctx.Tokens.Fabric as a bearer token to the published data agent\u2019s MCP endpoint above (initialize, notifications/initialized, tools/list, then tools/call). The agent must be published, and the published app calls it as its own identity, which needs access to it. Never return the token to the browser, bound the question and the answer, and show progress: an answer can take minutes.'
  )
  return lines.join('\n')
}

/** What Copilot receives for a message sent with Fabric data: the message (or, with none,
 *  a request to connect the data), then how to connect it. */
export function dataTurnPrompt(text: string, sources: readonly DataSource[]): string {
  const ask = text.trim() || `Connect ${sources.length === 1 ? 'this data' : 'these data sources'} to the app, and tell me what I could build with ${sources.length === 1 ? 'it' : 'them'}.`
  return `${ask}\n\n${connectDataContext(sources)}`
}

/** How a sent message remembers a piece of data (its chip in the transcript). */
export function toDataRef(source: DataSource): ChatDataRef {
  const uses = usesOf(source)
  return {
    name: source.item.name,
    type: source.item.type,
    workspace: source.workspaceName,
    ...(uses.includes('questions') ? { uses } : {})
  }
}

/* --------------------------- data waiting to send --------------------------- */

/** Data picked for each project's next message. Kept here so the chips survive the chat
 *  panel unmounting (switching tabs), like the draft. */
const pending = new Map<string, DataSource[]>()

export function pendingData(projectId: string): DataSource[] {
  return pending.get(projectId) ?? []
}

export function setPendingData(projectId: string, sources: readonly DataSource[]): void {
  if (sources.length > 0) pending.set(projectId, [...sources])
  else pending.delete(projectId)
}

/* --------------------------- recent workspaces --------------------------- */

const RECENT_KEY = 'fabricator.data.workspaces'
const RECENT_KEPT = 10

/** A workspace data was connected from, and when. */
export interface DataWorkspaceUse {
  id: string
  at: number
}

/** The workspaces data was last connected from, newest first. */
export function connectedFromWorkspaces(): DataWorkspaceUse[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]')
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (u): u is DataWorkspaceUse =>
        Boolean(u) && typeof u.id === 'string' && typeof u.at === 'number'
    )
  } catch {
    return []
  }
}

/** Remember that data was just connected from these workspaces. */
export function rememberConnectedFrom(workspaceIds: readonly string[], now = Date.now()): void {
  const ids = new Set(workspaceIds.map((id) => id.toLowerCase()))
  const kept = connectedFromWorkspaces().filter((u) => !ids.has(u.id.toLowerCase()))
  const next = [...[...ids].map((id) => ({ id, at: now })), ...kept].slice(0, RECENT_KEPT)
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next))
  } catch {
    // Storage full or unavailable: recents are a convenience.
  }
}

/**
 * The data picker's recent workspaces: the ones your apps deploy to and the ones
 * you connected data from, most recently used first, among the workspaces you
 * can open.
 */
export function recentDataWorkspaces(
  workspaces: readonly FabricWorkspace[],
  appUses: readonly WorkspaceUse[],
  connectedFrom: readonly DataWorkspaceUse[],
  limit = 5
): FabricWorkspace[] {
  const uses = [
    ...connectedFrom.map((u) => ({ key: u.id.toLowerCase(), at: u.at })),
    ...appUses.map((u) => ({ key: u.workspace.toLowerCase(), at: u.at }))
  ].sort((a, b) => b.at - a.at)
  const out: FabricWorkspace[] = []
  for (const { key } of uses) {
    if (out.length === limit) break
    const w = workspaces.find((x) => x.id.toLowerCase() === key || x.displayName.toLowerCase() === key)
    if (w && !out.includes(w)) out.push(w)
  }
  return out
}

/* --------------------------- existing connections --------------------------- */

async function readText(projectId: string, path: string): Promise<string | null> {
  try {
    const file = await window.api.projects.files.read(projectId, path)
    return file.error || file.binary || file.tooLarge ? null : (file.content ?? null)
  } catch {
    return null
  }
}

/** The data agents a function calls: the item ids in their MCP endpoints. */
export function dataAgentIdsIn(sources: readonly { text: string }[]): string[] {
  const ids: string[] = []
  for (const { text } of sources) {
    for (const m of text.matchAll(
      /\/dataagents\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi
    )) {
      ids.push(m[1].toLowerCase())
    }
  }
  return ids
}

/**
 * The item ids (lowercase) of the Fabric items the project already uses: its
 * Rayfin connectors in `rayfin/rayfin.yml`, the semantic models in its
 * `fabric.yaml`, and the data agents its functions call.
 */
export async function connectedItemIds(projectId: string): Promise<Set<string>> {
  const yml =
    (await readText(projectId, 'rayfin/rayfin.yml')) ?? (await readText(projectId, 'rayfin/rayfin.yaml'))
  const config = yml ? parseRayfinConfig(yml) : null
  const fromRayfin = (config?.connectors ?? []).flatMap((c) => (c.itemId ? [c.itemId] : []))
  let fromFunctions: string[] = []
  if (config?.functions.enabled) {
    const tree = await readProjectTree(projectId)
    const sources = await readFunctionSources(
      projectId,
      tree,
      config.functions.path || 'rayfin/functions'
    )
    fromFunctions = dataAgentIdsIn(sources)
  }
  let fromFabricYaml: string[] = []
  try {
    fromFabricYaml = (await window.api.fabric.projectSemanticModels(projectId)).map((m) => m.itemId)
  } catch {
    // Unreadable: the Rayfin connectors still count.
  }
  return new Set([...fromRayfin, ...fromFabricYaml, ...fromFunctions].map((id) => id.toLowerCase()))
}
