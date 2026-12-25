import { useEffect, useMemo, useState } from 'react'
import type { SupportingFabricState, SupportingListedItem } from '@shared/ipc'
import { knownSupportingStates, loadSupportingStates, type SupportingStates } from './fabricInfo'

/** How often a view in sight asks Fabric again, and how often while something may change any moment. */
const LATER_MS = 5 * 60_000
const SOON_MS = 60_000

/** A refresh or a run is going, or Fabric couldn't say how it stands. */
const unsettled = ({ refresh, run, needsSignIn, error }: SupportingFabricState): boolean =>
  [refresh, run].some((state) => state === 'running' || state === 'notStarted') ||
  needsSignIn ||
  Boolean(error)

/** What Fabric said about which items. */
interface Answer {
  projectId: string
  items: SupportingListedItem[]
  states: SupportingStates | null
}

/**
 * How the app's supporting items stand in Fabric, kept current while the view is
 * in sight: Home and other screens only cover a project, which stays mounted.
 * Undefined until Fabric first answers, null when it can't say.
 */
export function useSupportingStates(
  projectId: string,
  items: SupportingListedItem[],
  visible = true
): SupportingStates | null | undefined {
  const [known, setKnown] = useState<Answer | undefined>(() => {
    const states = knownSupportingStates(projectId, items)
    return states && { projectId, items, states }
  })
  useEffect(() => {
    if (!visible) return
    let alive = true
    let asking = false
    let answered = 0
    let answers = 0
    let wait = SOON_MS
    const ask = (): void => {
      asking = true
      void loadSupportingStates(projectId, items).then((states) => {
        if (!alive) return
        asking = false
        answered = Date.now()
        // What was just approved in the chat may not show in Fabric yet, so the first answer settles nothing.
        const settled = answers++ > 0 && states && ![...states.values()].some(unsettled)
        wait = settled ? LATER_MS : SOON_MS
        // When it can't say this time, what it said before still stands.
        setKnown((was) =>
          states || was?.projectId !== projectId ? { projectId, items, states } : was
        )
      })
    }
    ask()
    const timer = window.setInterval(() => {
      if (!asking && !document.hidden && Date.now() - answered >= wait) ask()
    }, SOON_MS / 4)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [projectId, items, visible])
  return useMemo(() => {
    if (known?.projectId !== projectId) return undefined
    if (!known.states) return null
    // What Fabric said of an item that has since been deleted there, or created again, no longer holds.
    const asked = new Map(known.items.map((item) => [item.key, item.itemId]))
    const same = new Set(
      items.flatMap(({ key, itemId }) => (itemId && asked.get(key) === itemId ? [key] : []))
    )
    return new Map([...known.states].filter(([key]) => same.has(key)))
  }, [known, projectId, items])
}
