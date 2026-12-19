import { useEffect, useMemo, useState } from 'react'
import type { StudioProject } from '@shared/ipc'
import { translator } from '../../i18n'
import {
  buildArchitecture,
  connectorAbility,
  connectorIdentity,
  ids,
  parseRayfinConfig,
  type AppArchitecture
} from '../../model/architecture'
import { parseFabricConfig } from '../../model/fabricConfig'
import { isFunctionSource } from '../../model/functionSources'
import { parseDataModel, type DataModel } from '../../model/parseSchema'
import { deriveRelationEdges } from '../../model/relationships'
import { connectionsOf } from './paths'
import { IDENTITY_LABEL } from './util'

export type Baseline = 'publish' | 'message'
const turnKey = (projectId: string): string => `rayfin.blueprint.beforeTurn.${projectId}`

// A save, merge or publish can follow the turn. Don't guess which entry in
// History is the message, and don't keep any project contents in preferences.
export async function rememberBeforeTurn(projectId: string): Promise<void> {
  try {
    localStorage.removeItem(turnKey(projectId))
    const head = await window.api.projects.git.head?.(projectId)
    if (head) localStorage.setItem(turnKey(projectId), head)
  } catch (error) {
    console.warn('Blueprint could not remember the version before this message', error)
  }
}

export function baselineCommit(project: StudioProject, baseline: Baseline): string | undefined {
  if (baseline === 'publish') {
    const production = project.team?.production
    return (production?.state === 'success' && production.sha) || project.lastDeploy?.commit
  }
  try {
    return localStorage.getItem(turnKey(project.id)) ?? undefined
  } catch (error) {
    console.warn('Blueprint could not read the version before this message', error)
    return undefined
  }
}

interface Snapshot {
  arch: AppArchitecture
  model: DataModel
}

export async function snapshotOf(
  projectName: string,
  files: Record<string, string>
): Promise<Snapshot | null> {
  const configFile = 'rayfin/rayfin.yml' in files ? 'rayfin/rayfin.yml' : 'rayfin/rayfin.yaml'
  const rayfinYml = files[configFile]
  const config = rayfinYml && parseRayfinConfig(rayfinYml)
  if (!config) return null
  const model = await parseDataModel(async (path) => files[path] ?? null)
  const functionSources = Object.entries(files).flatMap(([path, text]) =>
    isFunctionSource(path, config.functions.path) ? [{ path, text }] : []
  )
  const arch = buildArchitecture({
    projectName,
    configFile,
    rayfinYml,
    fabric: files['fabric.yaml'] ? parseFabricConfig(files['fabric.yaml']) : null,
    dataModel: model,
    functionSources
  })
  return 'error' in arch ? null : { arch, model }
}

interface Fact {
  node: string
  parent: string
  title: string
  detail: string
  signature: string
}

/** Compare the model, not translated prose, line numbers or file order. */
function facts({ arch, model }: Snapshot): Map<string, Fact> {
  const t = translator('blueprint')
  const result = new Map<string, Fact>()
  function add(
    key: string,
    node: string,
    parent: string,
    title: string,
    detail: string,
    value: unknown
  ): void {
    result.set(key, { node, parent, title, detail, signature: JSON.stringify(value) })
  }
  const cfg = arch.config
  add('app', ids.app, ids.app, arch.name, arch.name, [cfg.name, cfg.id])
  const settings = {
    website: cfg.hosting,
    signin: { ...cfg.auth, redirectUris: [...cfg.auth.redirectUris].sort() },
    storage: cfg.storage,
    database: cfg.data,
    functions: cfg.functions,
    secrets: null,
    connectors: null
  }
  for (const svc of arch.services) {
    if (!settings[svc.kind]) continue
    add(svc.id, svc.id, ids.app, svc.title, svc.status?.text ?? svc.summary, settings[svc.kind])
  }
  for (const { id, source, route } of connectionsOf(arch)) {
    for (const c of source.connectors) {
      const identity = connectorIdentity(c).identity
      const detail = [t(IDENTITY_LABEL[identity]), connectorAbility(c), c.database]
        .filter(Boolean)
        .join(' · ')
      add(`connector:${c.name}`, id, route.service, c.name, detail, {
        ...c,
        operations: [...c.operations].sort()
      })
    }
    for (const alias of source.modelAliases) {
      add(
        `model:${alias}`,
        id,
        route.service,
        alias,
        t('model.kinds.semanticModel'),
        source.semanticKey
      )
    }
    if (route.service === ids.service('functions')) {
      add(
        source.id,
        id,
        route.service,
        source.title,
        t(IDENTITY_LABEL[route.identity]),
        [...source.hosts].sort()
      )
    }
  }
  for (const f of arch.functions?.functions ?? []) {
    const dependencies = [
      ...f.audiences,
      ...f.hosts,
      ...f.secrets,
      ...(f.data ? [t('model.database.title')] : []),
      ...(f.storage ? [t('model.storage.title')] : [])
    ].sort()
    add(
      `function:${f.name}`,
      ids.fn(f),
      ids.service('functions'),
      `${f.name}()`,
      dependencies.join(', ') || t('model.functions.title'),
      [[...f.audiences].sort(), [...f.hosts].sort(), [...f.secrets].sort(), f.data, f.storage]
    )
  }
  for (const s of arch.keys.secrets) {
    add(
      `secret:${s.name}`,
      ids.service('secrets'),
      ids.service('functions'),
      s.name,
      t('model.secrets.title'),
      [s.declared, s.legacy]
    )
  }
  const db = ids.service('database')
  for (const e of model.entities) {
    const fields = e.fields
      .filter((f) => !f.relationTo)
      .map((f) => [f.name, f.type, f.optional, f.min, f.max, f.enumValues, f.primaryKey, f.unique])
      .sort()
    const grants = e.decorators?.map((d) => [d.name, d.args]).sort()
    add(
      `table:${e.name}`,
      db,
      db,
      e.customName ?? e.name,
      arch.database?.tables.find((table) => table.entity === e.name)?.accessLabel ?? e.access.label,
      [fields, grants, e.permissions]
    )
  }
  const edges = deriveRelationEdges(model.relations)
  for (const r of edges.pairs) {
    add(`relation:${r.id}`, db, db, `${r.a} ↔ ${r.b}`, r.label, [
      r.aVia,
      r.bVia,
      r.aMarker,
      r.bMarker,
      r.dashed
    ])
  }
  for (const r of edges.selfs) {
    add(`relation:${r.id}`, db, db, `${r.entity} ↔ ${r.entity}`, r.via, r.many)
  }
  return result
}

export interface ArchitectureChange {
  key: string
  node: string
  kind: 'added' | 'changed' | 'removed'
  title: string
  detail: string
}

export function compareArchitecture(before: Snapshot, now: Snapshot): ArchitectureChange[] {
  const previous = facts(before)
  const current = facts(now)
  const result: ArchitectureChange[] = []
  const services = new Set(now.arch.services.map((s) => s.id))
  for (const [key, f] of current) {
    const old = previous.get(key)
    if (old?.signature === f.signature) continue
    result.push({
      key,
      node: f.node,
      title: f.title,
      kind: old ? 'changed' : 'added',
      detail: old && old.detail !== f.detail ? `${old.detail} → ${f.detail}` : f.detail
    })
  }
  for (const [key, f] of previous) {
    if (current.has(key)) continue
    // A removed card has no live details. Mark the nearest remaining owner.
    const node = services.has(f.parent) ? f.parent : ids.app
    result.push({ key, node, title: f.title, detail: f.detail, kind: 'removed' })
  }
  return result
}

export type Comparison =
  { status: 'missing' | 'loading' | 'error' } | { status: 'ready'; items: ArchitectureChange[] }

export function useChanges(
  project: StudioProject,
  arch: AppArchitecture,
  model: DataModel | null,
  baseline: Baseline | null
): Comparison {
  const commit = baseline && baselineCommit(project, baseline)
  const [snapshot, setSnapshot] = useState<{ commit: string; before: Snapshot | null } | null>(null)
  useEffect(() => {
    if (!commit) return
    let alive = true
    const load = async (): Promise<Snapshot | null> => {
      const files = await window.api.projects.git.blueprint(project.id, commit)
      return files && snapshotOf(project.name, files)
    }
    void load().then(
      (before) => {
        if (alive) setSnapshot({ commit, before })
      },
      () => {
        if (alive) setSnapshot({ commit, before: null })
      }
    )
    return () => {
      alive = false
    }
  }, [project.id, project.name, commit])
  return useMemo((): Comparison => {
    if (!commit) return { status: 'missing' }
    if (!model) return { status: 'error' }
    if (snapshot?.commit !== commit) return { status: 'loading' }
    if (!snapshot.before) return { status: 'error' }
    return { status: 'ready', items: compareArchitecture(snapshot.before, { arch, model }) }
  }, [arch, model, snapshot, commit])
}
