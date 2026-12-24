import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, renderHook } from '@testing-library/react'
import { useChatActivity, type ChatActivities, type ChatNews } from './chatActivity'
import type { UIChatMessage } from './components/chat/types'

interface Shown {
  chats: Record<string, UIChatMessage[]>
  onScreen: string | null
}

/** A chat whose latest turn is as `turn` says; by default, it's running. */
function chat(turn: Partial<UIChatMessage> = {}): UIChatMessage[] {
  return [
    { id: 'u1', role: 'user', text: 'Add a chart', tools: [], pending: false },
    { id: 'a1', role: 'assistant', text: '', tools: [], pending: true, ...turn }
  ]
}

const question = (state: 'pending' | 'answered'): Partial<UIChatMessage> => ({
  questions: [{ id: 'q1', question: 'Bar or line?', allowFreeform: true, state }]
})

function follow(initial: Shown): {
  now: () => ChatActivities
  show: (next: Partial<Shown>) => void
  news: () => Array<[string, ChatNews]>
} {
  const onNews = vi.fn<(projectId: string, news: ChatNews) => void>()
  let shown = initial
  const { result, rerender } = renderHook(
    ({ chats, onScreen }: Shown) => useChatActivity(chats, onScreen, onNews),
    { initialProps: initial }
  )
  return {
    now: () => result.current,
    show: (next) => {
      shown = { ...shown, ...next }
      rerender(shown)
    },
    news: () => onNews.mock.calls
  }
}

afterEach(cleanup)

describe('useChatActivity', () => {
  it('follows a turn that runs while the user is elsewhere, until they look at its chat', () => {
    const activity = follow({ chats: { p1: chat({ pending: false }) }, onScreen: null })
    expect(activity.now()).toEqual({})

    activity.show({ chats: { p1: chat() } })
    expect(activity.now()).toEqual({ p1: 'working' })
    expect(activity.news()).toEqual([])

    activity.show({ chats: { p1: chat({ pending: false }) } })
    expect(activity.now()).toEqual({ p1: 'done' })
    expect(activity.news()).toEqual([['p1', 'done']])

    activity.show({ onScreen: 'p2' })
    expect(activity.now()).toEqual({ p1: 'done' })
    activity.show({ onScreen: 'p1' })
    expect(activity.now()).toEqual({})
    activity.show({ onScreen: null })
    expect(activity.now()).toEqual({})
  })

  it('calls for the user each time a turn needs an answer', () => {
    const activity = follow({ chats: { p1: chat() }, onScreen: null })
    activity.show({ chats: { p1: chat(question('pending')) } })
    expect(activity.now()).toEqual({ p1: 'waiting' })
    activity.show({ chats: { p1: chat(question('answered')) } })
    expect(activity.now()).toEqual({ p1: 'working' })
    activity.show({ chats: { p1: chat(question('pending')) } })
    expect(activity.news()).toEqual([
      ['p1', 'waiting'],
      ['p1', 'waiting']
    ])
  })

  it('tells a failure from a finish, and says nothing of a turn the user stopped', () => {
    const activity = follow({ chats: { p1: chat(), p2: chat() }, onScreen: null })
    activity.show({
      chats: {
        p1: chat({ pending: false, error: 'Rate limited' }),
        p2: chat({ pending: false, stopped: true })
      }
    })
    expect(activity.now()).toEqual({ p1: 'failed' })
    expect(activity.news()).toEqual([['p1', 'failed']])
  })

  it('reports a turn that ends on screen, for when Fabricator is behind another app', () => {
    const activity = follow({ chats: { p1: chat() }, onScreen: 'p1' })
    activity.show({ chats: { p1: chat({ pending: false }) } })
    expect(activity.news()).toEqual([['p1', 'done']])
    expect(activity.now()).toEqual({})
  })

  it('stays the same object while an answer streams, so nothing that shows it renders again', () => {
    const activity = follow({ chats: { p1: chat() }, onScreen: null })
    const before = activity.now()
    activity.show({ chats: { p1: chat({ text: 'Adding' }) } })
    activity.show({ chats: { p1: chat({ text: 'Adding a chart' }) } })
    expect(activity.now()).toBe(before)
  })
})
