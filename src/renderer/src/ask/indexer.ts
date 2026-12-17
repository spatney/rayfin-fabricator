// Keeps Ask's index of the projects on this computer up to date while the
// experiment is on. A project's facts are read again when the index has none
// or they're old (when the project list changes, and when Ask opens), and after
// a chat turn or a publish changed the app. One project at a time, in the
// background; Rust has Copilot summarize an app again only when its facts
// changed.
import { useEffect, useRef } from 'react'
import type { StudioProject } from '@shared/ipc'
import { readAppFacts } from './facts'

/** Facts older than this are read again. */
export const STALE_MS = 15 * 60_000

const waiting: string[] = []
let running = false
let enabled = false

/** Turn indexing on or off; off forgets what waits. */
export function setIndexing(on: boolean): void {
  enabled = on
  if (!on) waiting.length = 0
}

/** Read these projects' facts again, after the ones already waiting. */
export function indexProjects(projectIds: readonly string[]): void {
  if (!enabled) return
  for (const id of projectIds) if (!waiting.includes(id)) waiting.push(id)
  void drain()
}

async function drain(): Promise<void> {
  if (running) return
  running = true
  try {
    while (enabled && waiting.length > 0) {
      const id = waiting.shift()!
      try {
        const facts = await readAppFacts(id)
        if (!enabled) break
        await window.api.ask.putIndex(id, facts)
      } catch {
        // A project that can't be read now is read again next time.
      }
    }
  } finally {
    running = false
  }
}

/** Index the projects whose facts are missing, or older than {@link STALE_MS}. */
export async function indexStale(
  projects: readonly StudioProject[],
  now = Date.now()
): Promise<void> {
  if (!enabled) return
  const status = await window.api.ask.listIndex()
  const indexedAt = new Map(status.apps.map((a) => [a.projectId, Date.parse(a.indexedAt)]))
  indexProjects(
    projects
      .filter((p) => !p.missing)
      .filter((p) => {
        const at = indexedAt.get(p.id)
        return at === undefined || !(now - at < STALE_MS)
      })
      .map((p) => p.id)
  )
}

/** While `on`, keep the index of `projects` up to date as they come and go. */
export function useAskIndexer(on: boolean, projects: readonly StudioProject[] | undefined): void {
  const latest = useRef(projects)
  latest.current = projects
  useEffect(() => {
    setIndexing(on)
  }, [on])
  const ids = projects?.map((p) => p.id).join('\n') ?? ''
  useEffect(() => {
    if (!on || !latest.current) return
    indexStale(latest.current).catch(() => {})
  }, [on, ids])
}
