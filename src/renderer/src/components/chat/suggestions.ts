import { useEffect, useRef, useState } from 'react'
import type { Suggestion } from '@shared/ipc'
import { translator } from '../../i18n'

// A blank project gets free, built-in examples. Only an explicit New chat
// on an edited app can offer the manual Copilot action. Neither is implied
// by an empty transcript (including the moment before history loads).
export type IdeaMode = 'apps' | 'manual' | 'none'
const APP_IDEAS_KEY = 'fabricator.appIdeas.'
const unsavedModes = new Map<string, IdeaMode>()

export function rememberIdeaMode(projectId: string, mode: IdeaMode): void {
  try {
    if (mode === 'none') localStorage.removeItem(APP_IDEAS_KEY + projectId)
    else localStorage.setItem(APP_IDEAS_KEY + projectId, mode)
    unsavedModes.delete(projectId)
  } catch (error) {
    unsavedModes.set(projectId, mode)
    console.warn('Could not save the chat welcome for the next launch', error)
  }
}

export function ideaMode(projectId: string): IdeaMode {
  const unsaved = unsavedModes.get(projectId)
  if (unsaved) return unsaved
  try {
    const mode = localStorage.getItem(APP_IDEAS_KEY + projectId)
    return mode === 'apps' || mode === 'manual' ? mode : 'none'
  } catch (error) {
    console.warn('Could not read the chat welcome', error)
    return 'none'
  }
}

const STARTERS = [
  { id: 'expenses', glyph: 'credit-card' },
  { id: 'tasks', glyph: 'checklist' },
  { id: 'rooms', glyph: 'calendar' },
  { id: 'inventory', glyph: 'package' }
] as const

/** The row describes an app. Its prompt is a complete editable request. */
export function appIdeas() {
  const t = translator('chat')
  return STARTERS.map(({ id, glyph }) => ({
    id,
    glyph,
    title: t(`suggestions.${id}Title`),
    detail: t(`suggestions.${id}Detail`),
    text: t(`suggestions.${id}`)
  }))
}

type Generation = 'idle' | 'loading' | 'failed' | Suggestion[]

/** One request per click. Leaving the welcome cancels only a request we started. */
export function useCodeIdeas(projectId: string): { result: Generation; generate: () => void } {
  const [result, setResult] = useState<Generation>('idle')
  const running = useRef(false)
  useEffect(() => {
    return () => {
      if (!running.current) return
      running.current = false
      void window.api.chat.cancelSuggest(projectId).catch((error) => {
        console.warn('Could not stop generating ideas', error)
      })
    }
  }, [projectId])

  async function generate(): Promise<void> {
    if (running.current) return
    running.current = true
    setResult('loading')
    try {
      const set = await window.api.chat.suggest(projectId)
      if (running.current) setResult(set.ok && set.suggestions.length ? set.suggestions : 'failed')
    } catch (error) {
      if (running.current) {
        console.error('Could not generate ideas', error)
        setResult('failed')
      }
    } finally {
      running.current = false
    }
  }

  return { result, generate }
}
