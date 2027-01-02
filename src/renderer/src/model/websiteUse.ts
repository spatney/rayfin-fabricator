/**
 * What an app's website uses of the app itself, for Blueprint's Architecture view:
 * the functions its code calls, the tables and stored files it works with, and the
 * connectors it queries. Read from the website's source by the names the app gives
 * them, so a call built at run time doesn't show, and a name in passing doesn't count.
 */
import type { FileNode } from '@shared/ipc'
import type { AppArchitecture } from './architecture'
import { readProjectText } from './functionSources'
import { maskComments } from './parseSchema'

/** What the website's code uses, by name. */
export interface WebsiteUse {
  functions: string[]
  connectors: string[]
  /** Entities, by class name. */
  tables: string[]
  storage: boolean
}

/** Enough for the websites Fabricator's apps have; a huge one is read in part, which hides uses but invents none. */
const MAX_WEBSITE_FILES = 200

/** Whether a file is the website's own code: in its `src/`, and not a test, a type or generated. */
export function isWebsiteSource(path: string, websitePath: string): boolean {
  return (
    path.startsWith(`${websitePath ? `${websitePath}/` : ''}src/`) &&
    /\.(?:[cm]?[jt]sx?|vue|svelte)$/.test(path) &&
    !/\.d\.[cm]?ts$|\.(?:test|spec|generated)\.|(?:^|\/)__(?:tests|mocks)__\//.test(path)
  )
}

/** The text of the website's source files, found in the project's tree. */
export async function readWebsite(
  projectId: string,
  tree: FileNode[],
  websitePath: string
): Promise<string[]> {
  const prefix = `${websitePath ? `${websitePath}/` : ''}src/`
  const paths: string[] = []
  const walk = (nodes: FileNode[]): void => {
    for (const n of nodes) {
      if (n.ignored) continue
      if (n.type === 'dir') {
        // Only go down the way to the website's source, and inside it.
        if (prefix.startsWith(`${n.path}/`) || n.path.startsWith(prefix)) walk(n.children ?? [])
      } else if (isWebsiteSource(n.path, websitePath)) {
        paths.push(n.path)
      }
    }
  }
  walk(tree)
  const texts = await Promise.all(
    paths.slice(0, MAX_WEBSITE_FILES).map((path) => readProjectText(projectId, path))
  )
  return texts.filter((text) => text !== null)
}

const escaped = (name: string): string => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The `names` the code reads on `member`: `functions.getWeather`, `functions['getWeather']`. */
function membersOf(code: string, member: string, names: string[]): string[] {
  return names.filter((name) => {
    const at = escaped(name)
    const dotted = `\\??\\.\\s*${at}\\b`
    const quoted = `(?:\\?\\.)?\\s*\\[\\s*['"\`]${at}['"\`]\\s*\\]`
    return new RegExp(`\\b${member}\\s*(?:${dotted}|${quoted})`).test(code)
  })
}

/**
 * The `names` that an app drawn by morphein says between quotes after one of the `keys`,
 * such as `data: 'Task'`, or gives to one of the `totals` of its expressions: `count(Task, late)`.
 */
function saidIn(code: string, keys: string, names: string[], totals?: string): string[] {
  return names.filter((name) => {
    const at = escaped(name)
    return (
      new RegExp(`\\b(?:${keys})\\s*:\\s*(['"\`])${at}\\1`).test(code) ||
      (totals !== undefined && new RegExp(`\\b(?:${totals})\\(\\s*${at}\\b`).test(code))
    )
  })
}

/** What the website's code uses of what the app has. */
export function websiteUse(
  texts: string[],
  has: { functions: string[]; connectors: string[]; tables: string[] }
): WebsiteUse {
  const use: WebsiteUse = { functions: [], connectors: [], tables: [], storage: false }
  const note = (list: string[], names: string[]): void => {
    for (const name of names) if (!list.includes(name)) list.push(name)
  }
  for (const text of texts) {
    // A long comment leaves a long gap, which would take long to look past.
    const code = maskComments(text).replace(/\s+/g, ' ')
    note(use.functions, membersOf(code, 'functions', has.functions))
    note(use.connectors, membersOf(code, 'connectors', has.connectors))
    note(use.tables, membersOf(code, 'data', has.tables))
    // A shared hook takes the connector's name: `connection: 'sales'`. Its entry in
    // the list of all connectors (`'sales': salesConfig`) isn't a use of it.
    if (/connect(?:ion|or)|semantic\w*model/i.test(code)) {
      note(
        use.connectors,
        has.connectors.filter((name) =>
          new RegExp(`(['"\`])${escaped(name)}\\1(?!\\s*:)`).test(code)
        )
      )
    }
    use.storage ||= /\.\s*storage\s*\??\.\s*[A-Z]\w*\s*\??\./.test(code)
    // An app of the Protos template says in a spec what morphein asks the app for.
    if (/['"](?:@morphein\/\w+|morphein)['"]/.test(code)) {
      note(use.functions, saidIn(code, 'call', has.functions))
      note(
        use.tables,
        saidIn(code, 'data|from|create|update|delete', has.tables, 'count|sum|avg|min|max|first|last')
      )
      use.storage ||= /(['"])(?:photo|file)\1/.test(code)
    }
  }
  return use
}

/** The app with what its website uses. */
export function withWebsiteUse(arch: AppArchitecture, texts: string[]): AppArchitecture {
  if (!texts.length || !arch.config.hosting.enabled) return arch
  return {
    ...arch,
    website: websiteUse(texts, {
      functions: arch.functions?.functions.map((f) => f.name) ?? [],
      connectors: arch.config.connectors.map((c) => c.name),
      tables: arch.database?.tables.map((table) => table.entity) ?? []
    })
  }
}
