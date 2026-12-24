import { useEffect, useMemo, useRef, useState } from 'react'
import type { PipelineRun, PublishTarget } from '@shared/pipelines'
import type { PublishActivity } from '../../chatActivity'
import { publishedSince, unfinished } from './model'

/** Something about a run the user might be waiting for. */
export type RunNews = Exclude<PublishActivity, 'publishing'>

/** What a run is up to. One that was ended has nothing to say. */
export function activityOf(run: PipelineRun): PublishActivity | undefined {
  switch (run.status) {
    case 'running':
      return 'publishing'
    case 'waiting':
      return run.tasks.some((task) => task.status === 'waiting' && task.phase === 'merge')
        ? 'publishWaiting'
        : 'publishing'
    case 'paused':
    case 'interrupted':
    case 'uncertain':
    case 'destructive':
      return 'publishWaiting'
    case 'failed':
      return 'publishFailed'
    case 'succeeded':
      return 'published'
    case 'stopped':
      return undefined
  }
}

/**
 * Follow the publish pipelines of every project. `onScreen` is the project the user is looking
 * at, where a finished run stops being news. `onNews` hears when a run starts waiting for the
 * user, runs into a problem or is done, in any project, and `onPublished` where one published.
 */
export function usePublishActivity(
  onScreen: string | null,
  onNews: (projectId: string, run: PipelineRun, news: RunNews) => void,
  onPublished: (projectId: string, run: PipelineRun, apps: PublishTarget[]) => void
): Readonly<Record<string, PublishActivity>> {
  const [runs, setRuns] = useState<Readonly<Record<string, PipelineRun>>>({})
  const hear = useRef({ onNews, onPublished })
  hear.current = { onNews, onPublished }

  useEffect(() => {
    let current = true
    let clock = 0
    let reading = 0
    const latest = new Map<string, PipelineRun>()
    const heard = new Map<string, number>()
    const stop = window.api.pipelines.onRun(({ projectId, run }) => {
      const before = latest.get(projectId)
      latest.set(projectId, run)
      heard.set(projectId, ++clock)
      setRuns((all) => ({ ...all, [projectId]: run }))
      const apps = publishedSince(before, run)
      if (apps.length) hear.current.onPublished(projectId, run, apps)
      const news = activityOf(run)
      if (!news || news === 'publishing') return
      if (before?.id === run.id && activityOf(before) === news) return
      hear.current.onNews(projectId, run, news)
    })
    // Another window doesn't say how its runs go on, so look again on coming back to this one.
    const read = async (): Promise<void> => {
      const asked = (reading = ++clock)
      try {
        const list = await window.api.pipelines.unfinished()
        if (!current || asked !== reading) return
        const found = new Map(list.map(({ projectId, run }) => [projectId, run]))
        // What was heard while they were read is newer.
        const older = (projectId: string): boolean => (heard.get(projectId) ?? 0) < asked
        for (const [projectId, run] of found) if (older(projectId)) latest.set(projectId, run)
        setRuns((all) => {
          const next = { ...all }
          for (const [projectId, run] of Object.entries(all))
            if (older(projectId) && unfinished(run)) delete next[projectId]
          for (const [projectId, run] of found) if (older(projectId)) next[projectId] = run
          return next
        })
      } catch (reason) {
        console.warn('Could not read the publish pipelines under way', reason)
      }
    }
    const look = (): void => void read()
    look()
    window.addEventListener('focus', look)
    return () => {
      current = false
      stop()
      window.removeEventListener('focus', look)
    }
  }, [])

  useEffect(() => {
    if (onScreen === null || runs[onScreen]?.status !== 'succeeded') return
    setRuns((all) => {
      const rest = { ...all }
      delete rest[onScreen]
      return rest
    })
  }, [onScreen, runs])

  return useMemo(() => {
    const activities: Record<string, PublishActivity> = {}
    for (const [projectId, run] of Object.entries(runs)) {
      const activity = activityOf(run)
      if (activity) activities[projectId] = activity
    }
    return activities
  }, [runs])
}
