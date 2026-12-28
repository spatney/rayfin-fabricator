import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ChatToolCall, StudioProject } from '@shared/ipc'
import type {
  KaizenEvent,
  KaizenRun,
  KaizenSource,
  KaizenSpecPatch,
  KaizenState,
  KaizenStatus
} from '@shared/kaizen'

/** How a run in this window is getting on. */
export interface KaizenLive {
  startedAt: number
  /** What's being read, until Copilot starts. */
  source?: KaizenSource
  reviewing: boolean
  /** Copilot's steps. */
  tools: ChatToolCall[]
}

export interface KaizenController {
  state: KaizenState | null
  /** Why the last thing asked for didn't happen. */
  error: string | null
  running: boolean
  live: KaizenLive | null
  run: () => void
  stop: () => void
  /** Move a suggestion to another list, in the open project unless told which. Whether it worked. */
  mark: (id: string, status: KaizenStatus, projectId?: string) => Promise<boolean>
  /** Change the spec, or only make its file. Whether it worked. */
  save: (patch?: KaizenSpecPatch) => Promise<boolean>
}

/** How often to ask after a run in another window, which hears how it goes instead. */
const ELSEWHERE_MS = 5_000

const FRESH: Omit<KaizenLive, 'startedAt'> = { reviewing: false, tools: [] }

function advance(live: KaizenLive | undefined, event: KaizenEvent): KaizenLive {
  const now = live ?? { ...FRESH, startedAt: Date.now() }
  switch (event.type) {
    case 'started':
      return { ...FRESH, startedAt: Date.now() }
    case 'reading':
      return { ...now, source: event.source }
    case 'reviewing':
      return { ...now, reviewing: true }
    case 'activity': {
      const known = now.tools.some((tool) => tool.id === event.tool.id)
      const tools = known
        ? now.tools.map((tool) => (tool.id === event.tool.id ? event.tool : tool))
        : [...now.tools, event.tool]
      return { ...now, tools }
    }
    default:
      return now
  }
}

function message(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

/**
 * Kaizen for the open project. The Workbench owns it, so a run and the tab's
 * badge carry on whatever view is showing.
 */
export function useKaizen(
  project: StudioProject | null,
  {
    enabled,
    visible,
    refreshKey,
    onNews
  }: {
    enabled: boolean
    /** Kaizen is on screen, so what's new there has been seen. */
    visible: boolean
    /** Changes when the project's files do. */
    refreshKey: unknown
    /** A scheduled run ended, in any project. */
    onNews: (projectId: string, run: KaizenRun) => void
  }
): KaizenController {
  const id = enabled && project && !project.team ? project.id : null
  const [loaded, setLoaded] = useState<{ id: string; state: KaizenState } | null>(null)
  const [failed, setFailed] = useState<{ id: string; error: string } | null>(null)
  const [lives, setLives] = useState<Record<string, KaizenLive>>({})
  const idRef = useRef(id)
  idRef.current = id
  const newsRef = useRef(onNews)
  newsRef.current = onNews

  /** Do something for a project, and show the state it leaves if it's the open one. */
  const ask = useCallback(
    async (
      call: (projectId: string) => Promise<KaizenState>,
      projectId = idRef.current
    ): Promise<boolean> => {
      if (!projectId) return false
      try {
        const state = await call(projectId)
        if (idRef.current === projectId) {
          setLoaded({ id: projectId, state })
          setFailed(null)
        }
        return true
      } catch (reason) {
        if (idRef.current === projectId) setFailed({ id: projectId, error: message(reason) })
        return false
      }
    },
    []
  )

  const load = useCallback(() => void ask((projectId) => window.api.kaizen.load(projectId)), [ask])
  const published = project?.lastDeploy?.at
  useEffect(() => {
    if (id) load()
  }, [id, visible, refreshKey, published, load])

  useEffect(() => {
    if (!enabled) return
    const stop = window.api.kaizen.onEvent(({ projectId, event }) => {
      if (event.type === 'done') {
        setLives(({ [projectId]: _, ...others }) => others)
        if (idRef.current === projectId) load()
        if (event.run.trigger === 'schedule') newsRef.current(projectId, event.run)
        return
      }
      setLives((all) => ({ ...all, [projectId]: advance(all[projectId], event) }))
      if (event.type !== 'suggestion') return
      // Show it as it's found.
      setLoaded((current) => {
        if (current?.id !== projectId) return current
        const { suggestions } = current.state
        // Copilot knows the suggestions as they were when it started. What the user
        // dismissed or sent since then stays that way.
        const known = suggestions.find((s) => s.id === event.suggestion.id)
        if (known && known.status !== 'open') return current
        const others = suggestions.filter((s) => s !== known)
        return {
          ...current,
          state: { ...current.state, suggestions: [event.suggestion, ...others] }
        }
      })
    })
    return () => {
      stop()
      // Turning Kaizen off ends its runs, and nobody hears that they did.
      setLives({})
    }
  }, [enabled, load])

  const state = id && loaded?.id === id ? loaded.state : null
  const live = (id && lives[id]) || null

  const elsewhere = Boolean(state?.running && !live)
  useEffect(() => {
    if (!elsewhere) return
    const timer = window.setInterval(load, ELSEWHERE_MS)
    return () => window.clearInterval(timer)
  }, [elsewhere, load])

  const isNew = Boolean(state && (state.unseen > 0 || state.unseenProblem))
  useEffect(() => {
    if (!id || !visible || !isNew) return
    window.api.kaizen.seen(id).then(
      () =>
        setLoaded((current) =>
          current?.id === id
            ? { ...current, state: { ...current.state, unseen: 0, unseenProblem: false } }
            : current
        ),
      () => {}
    )
  }, [id, visible, isNew])

  return useMemo(
    () => ({
      state,
      error: id && failed?.id === id ? failed.error : null,
      running: Boolean(live || state?.running),
      live,
      run: () => {
        setFailed(null)
        void ask((projectId) => window.api.kaizen.run(projectId))
      },
      stop: () => {
        if (idRef.current) void window.api.kaizen.cancel(idRef.current)
      },
      mark: (suggestion, status, of) =>
        ask((id) => window.api.kaizen.mark(id, suggestion, status), of),
      save: (patch) => ask((projectId) => window.api.kaizen.save(projectId, patch))
    }),
    [state, live, id, failed, ask]
  )
}
