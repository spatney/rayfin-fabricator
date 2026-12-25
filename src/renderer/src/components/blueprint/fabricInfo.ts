/**
 * What Fabric can say about the sources an app connects to: workspace names
 * (with their capacity), semantic models' names, owners and links, and how the
 * supporting items behind them stand. Read with the Fabric sign-in through calls
 * that never throw, cached briefly so moving between Blueprint views doesn't ask
 * again. Failures aren't cached, so signing in later fills the names in.
 */
import type {
  FabricWorkspace,
  SupportingFabricState,
  SupportingListedItem,
  WorkspaceModel
} from '@shared/ipc'
import type { AppArchitecture } from '../../model/architecture'

export interface FabricInfo {
  /** By lowercase workspace id. */
  workspaces: Map<string, FabricWorkspace>
  /** By lowercase item id. */
  models: Map<string, WorkspaceModel>
}

const TTL_MS = 5 * 60_000

let workspaces: { at: number; value: Promise<Map<string, FabricWorkspace> | null> } | null = null
const models = new Map<string, { at: number; value: Promise<WorkspaceModel[] | null> }>()

const fresh = (at: number): boolean => Date.now() - at < TTL_MS

function loadWorkspaces(): Promise<Map<string, FabricWorkspace> | null> {
  if (workspaces && fresh(workspaces.at)) return workspaces.value
  const value = (async () => {
    try {
      const res = await window.api.fabric.listWorkspaces()
      if (!res.ok || !res.workspaces) return null
      return new Map(res.workspaces.map((w) => [w.id.toLowerCase(), w]))
    } catch {
      return null
    }
  })()
  workspaces = { at: Date.now(), value }
  void value.then((v) => {
    if (!v && workspaces?.value === value) workspaces = null
  })
  return value
}

function loadModels(workspaceId: string): Promise<WorkspaceModel[] | null> {
  const key = workspaceId.toLowerCase()
  const cached = models.get(key)
  if (cached && fresh(cached.at)) return cached.value
  const value = (async () => {
    try {
      const res = await window.api.fabric.listWorkspaceModels(workspaceId)
      return res.ok ? res.models : null
    } catch {
      return null
    }
  })()
  models.set(key, { at: Date.now(), value })
  void value.then((v) => {
    if (!v && models.get(key)?.value === value) models.delete(key)
  })
  return value
}

/** Look up the workspaces and semantic models an app's sources live in. */
export async function loadFabricInfo(opts: {
  workspaceIds: string[]
  /** Workspaces holding semantic models to name. */
  modelWorkspaceIds: string[]
}): Promise<FabricInfo> {
  const info: FabricInfo = { workspaces: new Map(), models: new Map() }
  if (opts.workspaceIds.length === 0 && opts.modelWorkspaceIds.length === 0) return info
  const [ws, ...lists] = await Promise.all([
    opts.workspaceIds.length ? loadWorkspaces() : Promise.resolve(null),
    ...[...new Set(opts.modelWorkspaceIds.map((w) => w.toLowerCase()))].map((w) => loadModels(w))
  ])
  for (const id of opts.workspaceIds) {
    const w = ws?.get(id.toLowerCase())
    if (w) info.workspaces.set(id.toLowerCase(), w)
  }
  for (const list of lists) {
    for (const m of list ?? []) if (m.id) info.models.set(m.id.toLowerCase(), m)
  }
  return info
}

/** The app with its semantic models under their names in Fabric; a supporting item keeps the one its folder gives it. */
export function withFabricNames(arch: AppArchitecture, info: FabricInfo | null): AppArchitecture {
  if (!info?.models.size) return arch
  return {
    ...arch,
    sources: arch.sources.map((source) => {
      const name = !source.supporting && source.itemId && info.models.get(source.itemId.toLowerCase())?.name
      return name ? { ...source, title: name } : source
    })
  }
}

/** What Fabric says about an app's supporting items, by their key. */
export type SupportingStates = ReadonlyMap<string, SupportingFabricState>

/** Moving between Blueprint's views doesn't ask twice; otherwise a run or a refresh may have started meanwhile. */
const STATE_TTL_MS = 5_000
let supporting: {
  key: string
  /** When it was answered. While it's being asked, it's new. */
  at: number
  value: Promise<SupportingStates | null>
} | null = null
let answered: { key: string; states: SupportingStates } | null = null

/** The same for the same items, in any order: applying one or running a notebook asks again. */
const statesKey = (projectId: string, items: SupportingListedItem[]): string =>
  JSON.stringify([
    projectId,
    ...items.map((i) => JSON.stringify([i.itemId, i.appliedAt, i.written?.map((w) => w.writtenAt)])).sort()
  ])

/** What Fabric last said about these items, to show until it answers again. */
export function knownSupportingStates(
  projectId: string,
  items: SupportingListedItem[]
): SupportingStates | undefined {
  return answered?.key === statesKey(projectId, items) ? answered.states : undefined
}

/** How the app's supporting items stand in Fabric: their latest refreshes and runs. Null when it can't say. */
export function loadSupportingStates(
  projectId: string,
  items: SupportingListedItem[]
): Promise<SupportingStates | null> {
  if (!items.some((i) => i.itemId)) return Promise.resolve(null)
  const key = statesKey(projectId, items)
  if (supporting?.key === key && Date.now() - supporting.at < STATE_TTL_MS) return supporting.value
  const value = (async () => {
    try {
      const states = await window.api.supportingItems.fabric(projectId)
      return new Map(states.map((s) => [s.key, s]))
    } catch {
      return null
    }
  })()
  const mine = { key, at: Number.POSITIVE_INFINITY, value }
  supporting = mine
  void value.then((states) => {
    mine.at = Date.now()
    const whole = states && ![...states.values()].some((s) => s.needsSignIn || s.error)
    if (whole) answered = { key, states }
    else if (supporting === mine) supporting = null
  })
  return value
}

/** Forget cached lookups (tests, and after signing in to another account). */
export function clearFabricInfo(): void {
  workspaces = null
  models.clear()
  supporting = null
  answered = null
}
