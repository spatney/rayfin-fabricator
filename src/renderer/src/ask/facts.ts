// What Ask reads from a project's files for its index: the entities as the
// data API names them, the functions with their handlers' parameters, the
// connectors (and a SQL connector's entities), and the start of the README.
// It's read with the parsers the Blueprint uses, from the files alone, so no
// backend needs to run. Rust checks and limits it again (services::ask::facts).
import pluralize from 'pluralize'
import type { AskAppFacts, AskConnector, AskEntity, AskField, FileNode } from '@shared/ipc'
import {
  parseRayfinConfig,
  scanFunctions,
  SQL_CONNECTOR_TYPES,
  type RayfinConfig
} from '../model/architecture'
import { readFunctionSources, readProjectText, readProjectTree } from '../model/functionSources'
import {
  maskComments,
  parseDataModel,
  parseEntityClasses,
  type DataModel,
  type FileReader,
  type ModelEntity,
  type ModelField
} from '../model/parseSchema'
import { connectorDir } from '../model/sqlSource'

/** The most of the README Ask keeps. */
export const README_CHARS = 2000
const SIGNATURE_CHARS = 400

/**
 * An entity's list query in the data API, as Rayfin's SDK names it: the
 * entity's name, plural, with its first letter lowercase (`Order` → `orders`).
 */
export function rootOf(entity: string): string {
  const plural = pluralize.plural(entity)
  return plural.charAt(0).toLowerCase() + plural.slice(1)
}

function fieldFacts(field: ModelField): AskField {
  const out: AskField = { name: field.name, type: field.type }
  if (field.optional) out.optional = true
  if (field.enumValues?.length) out.values = field.enumValues
  if (field.relationTo) {
    out.to = field.relationTo
    if (field.relationKind === 'many') out.many = true
  }
  return out
}

/** An entity as Ask keeps it; its name is `@entity('Name')`'s when it has one. */
export function entityFacts(entity: ModelEntity): AskEntity {
  const name = entity.customName ?? entity.name
  const out: AskEntity = { name, root: rootOf(name), fields: entity.fields.map(fieldFacts) }
  if (entity.permissions.length) out.access = entity.access.label
  return out
}

/**
 * A handler's parameters and return type: what follows the function's name in
 * `udf.func('name', <here> =>`, on one line. Undefined when it can't be found.
 */
export function signatureOf(source: string, name: string): string | undefined {
  const src = maskComments(source)
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const start = new RegExp(`\\budf\\s*\\.\\s*func\\s*\\(\\s*(['"\`])${escaped}\\1\\s*,\\s*`).exec(
    src
  )
  if (!start) return undefined
  const from = start.index + start[0].length
  const arrow = src.indexOf('=>', from)
  if (arrow < 0 || arrow - from > 2000) return undefined
  const text = src
    .slice(from, arrow)
    .replace(/^\s*async\s+/, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text.startsWith('(')) return undefined
  return text.length > SIGNATURE_CHARS ? `${text.slice(0, SIGNATURE_CHARS)}…` : text
}

/** What's read from a project's files, before it's turned into facts. */
export interface AppSources {
  config: RayfinConfig | null
  model: DataModel
  functions: { path: string; text: string }[]
  /** Each SQL connector's TypeScript files. */
  connectorFiles: Record<string, { path: string; text: string }[]>
  readme: string | null
}

/** The facts in what was read. Pure, so it's tested without a project. */
export function buildAppFacts(sources: AppSources): AskAppFacts {
  const config = sources.config
  const scan = scanFunctions(sources.functions)
  const seen = new Set<string>()
  const functions = scan.functions.flatMap((f) => {
    if (seen.has(f.name)) return []
    seen.add(f.name)
    const file = sources.functions.find((s) => s.path === f.file)
    const signature = file ? signatureOf(file.text, f.name) : undefined
    return [signature ? { name: f.name, signature } : { name: f.name }]
  })
  const connectors: AskConnector[] = (config?.connectors ?? []).map((c) => {
    const out: AskConnector = { name: c.name, type: c.type, operations: c.operations }
    const files = sources.connectorFiles[c.name] ?? []
    const entities = files
      .flatMap((file) => parseEntityClasses(file.text, file.path))
      .map(entityFacts)
    if (entities.length) out.entities = entities
    return out
  })
  const services = config
    ? [
        config.data.enabled && 'data',
        config.functions.enabled && 'functions',
        config.storage.enabled && 'storage',
        config.hosting.enabled && 'staticHosting',
        config.auth.enabled && 'auth'
      ].filter((s): s is string => Boolean(s))
    : []
  const facts: AskAppFacts = {
    entities: config && !config.data.enabled ? [] : sources.model.entities.map(entityFacts),
    functions: config && !config.functions.enabled ? [] : functions,
    connectors,
    services,
    entraExchange: Boolean(config?.auth.externalEntraExchange)
  }
  const readme = sources.readme?.trim()
  if (readme) facts.readme = readme.slice(0, README_CHARS)
  return facts
}

/** The TypeScript files in each SQL connector's folder, from the project's tree. */
function connectorSourcePaths(
  tree: FileNode[],
  config: RayfinConfig | null
): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const c of config?.connectors ?? []) {
    if (!SQL_CONNECTOR_TYPES.has(c.type)) continue
    const dir = `${connectorDir(c.name)}/`
    const paths: string[] = []
    const walk = (nodes: FileNode[]): void => {
      for (const n of nodes) {
        if (n.ignored) continue
        if (n.type === 'dir') {
          if (dir.startsWith(`${n.path}/`) || n.path.startsWith(dir)) walk(n.children ?? [])
        } else if (
          n.path.startsWith(dir) &&
          /\.ts$/.test(n.path) &&
          !/\.d\.ts$|\/schema\.ts$/.test(n.path)
        ) {
          paths.push(n.path)
        }
      }
    }
    walk(tree)
    out[c.name] = paths.slice(0, 40)
  }
  return out
}

/** Read a project's facts for Ask from its files. */
export async function readAppFacts(projectId: string): Promise<AskAppFacts> {
  const read: FileReader = (path) => readProjectText(projectId, path)
  const yml = (await read('rayfin/rayfin.yml')) ?? (await read('rayfin/rayfin.yaml'))
  const config = yml ? parseRayfinConfig(yml) : null
  const [model, tree, readme] = await Promise.all([
    parseDataModel(read),
    readProjectTree(projectId),
    read('README.md')
  ])
  const functions = config?.functions.enabled
    ? await readFunctionSources(projectId, tree, config.functions.path)
    : []
  const connectorFiles: AppSources['connectorFiles'] = {}
  for (const [name, paths] of Object.entries(connectorSourcePaths(tree, config))) {
    const files = await Promise.all(paths.map(async (path) => ({ path, text: await read(path) })))
    connectorFiles[name] = files.flatMap((f) =>
      f.text == null ? [] : [{ path: f.path, text: f.text }]
    )
  }
  return buildAppFacts({ config, model, functions, connectorFiles, readme })
}
