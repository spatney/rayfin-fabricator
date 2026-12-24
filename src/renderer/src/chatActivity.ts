import { useEffect, useMemo, useRef, useState } from 'react'
import { awaitedInput } from './components/chat/awaiting'
import type { UIChatMessage } from './components/chat/types'

/**
 * What a project's chat is up to, for the places that aren't that chat: Copilot
 * is working or waits for the user, or it finished (or failed) since the user
 * last looked.
 */
export type ChatActivity = 'working' | 'waiting' | 'done' | 'failed'

/** The same for the project's publish pipelines. */
export type PublishActivity = 'publishing' | 'publishWaiting' | 'published' | 'publishFailed'

export type ProjectActivity = ChatActivity | PublishActivity

/** What an activity is called; keys in the `app` catalog. */
export const ACTIVITY_LABEL = {
  working: 'activity.working',
  waiting: 'activity.waiting',
  done: 'activity.done',
  failed: 'activity.failed',
  publishing: 'activity.publishing',
  publishWaiting: 'activity.publishWaiting',
  published: 'activity.published',
  publishFailed: 'activity.publishFailed'
} as const satisfies Record<ProjectActivity, string>

/** What an activity looks like: publishing looks like Copilot's work. */
export const ACTIVITY_LOOK: Readonly<Record<ProjectActivity, ChatActivity>> = {
  working: 'working',
  waiting: 'waiting',
  done: 'done',
  failed: 'failed',
  publishing: 'working',
  publishWaiting: 'waiting',
  published: 'done',
  publishFailed: 'failed'
}

/** Which activity to show for several at once: the one that most wants the user first. */
export const ACTIVITY_URGENCY: readonly ProjectActivity[] = [
  'waiting',
  'publishWaiting',
  'failed',
  'publishFailed',
  'done',
  'published',
  'working',
  'publishing'
]

/** Activity by project. A project with nothing to say isn't in it. */
export type ProjectActivities = Readonly<Record<string, ProjectActivity>>
export type ChatActivities = Readonly<Record<string, ChatActivity>>

/** Every project's most urgent activity, of those in `all`. */
export function mostUrgent(...all: ProjectActivities[]): ProjectActivities {
  const found: Record<string, ProjectActivity> = {}
  const rank = (activity: ProjectActivity): number => ACTIVITY_URGENCY.indexOf(activity)
  for (const [projectId, activity] of all.flatMap((activities) => Object.entries(activities))) {
    const known = found[projectId]
    if (!known || rank(activity) < rank(known)) found[projectId] = activity
  }
  return found
}

/** Something in a chat the user might be waiting for. */
export type ChatNews = Exclude<ChatActivity, 'working'>

type Chats = Readonly<Record<string, UIChatMessage[]>>
type Live = 'working' | 'waiting'

function lastAnswer(messages: readonly UIChatMessage[]): UIChatMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'assistant') return messages[i]
  }
  return undefined
}

function sameAs(a: Readonly<Record<string, Live>>, b: Readonly<Record<string, Live>>): boolean {
  const ids = Object.keys(a)
  return ids.length === Object.keys(b).length && ids.every((id) => a[id] === b[id])
}

/** The projects whose turn runs. The same object while none of them changes, however fast an answer streams. */
function useLive(chats: Chats): Readonly<Record<string, Live>> {
  const kept = useRef<Readonly<Record<string, Live>>>({})
  return useMemo(() => {
    const now: Record<string, Live> = {}
    for (const [projectId, messages] of Object.entries(chats)) {
      const turn = lastAnswer(messages)
      if (turn?.pending) now[projectId] = awaitedInput(turn) ? 'waiting' : 'working'
    }
    if (!sameAs(kept.current, now)) kept.current = now
    return kept.current
  }, [chats])
}

/**
 * Follow every project's chat. `onScreen` is the project whose chat the user is
 * looking at: its results are seen as they come. `onNews` hears when Copilot
 * starts waiting for the user, finishes or fails, in any project, but not when
 * the user stopped it.
 */
export function useChatActivity(
  chats: Chats,
  onScreen: string | null,
  onNews: (projectId: string, news: ChatNews) => void
): ChatActivities {
  const live = useLive(chats)
  const [results, setResults] = useState<Readonly<Record<string, 'done' | 'failed'>>>({})
  const before = useRef(live)
  const latest = useRef({ chats, onScreen, onNews })
  latest.current = { chats, onScreen, onNews }

  useEffect(() => {
    const previous = before.current
    before.current = live
    for (const projectId of new Set([...Object.keys(previous), ...Object.keys(live)])) {
      const now = live[projectId]
      if (now === previous[projectId]) continue
      if (now === 'waiting') latest.current.onNews(projectId, 'waiting')
      if (now) continue
      const turn = lastAnswer(latest.current.chats[projectId] ?? [])
      if (!turn || turn.stopped) continue
      const result = turn.error ? 'failed' : 'done'
      if (latest.current.onScreen !== projectId) {
        setResults((all) => ({ ...all, [projectId]: result }))
      }
      latest.current.onNews(projectId, result)
    }
  }, [live])

  useEffect(() => {
    if (onScreen === null) return
    setResults((all) => {
      if (!(onScreen in all)) return all
      const rest = { ...all }
      delete rest[onScreen]
      return rest
    })
  }, [onScreen, results])

  return useMemo(() => ({ ...results, ...live }), [results, live])
}
