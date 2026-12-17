import { useCallback, useEffect, useState } from 'react'
import type { AskIndexStatus } from '@shared/ipc'

const EMPTY: AskIndexStatus = { apps: [], summarizing: 0 }

/** The apps Ask knows, kept current as the index changes. */
export function useAskIndex(): { status: AskIndexStatus; loaded: boolean; reload: () => void } {
  const [status, setStatus] = useState<AskIndexStatus>(EMPTY)
  const [loaded, setLoaded] = useState(false)
  const reload = useCallback(() => {
    window.api.ask
      .listIndex()
      .then(setStatus)
      .catch(() => {})
      .finally(() => setLoaded(true))
  }, [])
  useEffect(() => {
    reload()
    return window.api.ask.onIndex((next) => {
      setStatus(next)
      setLoaded(true)
    })
  }, [reload])
  return { status, loaded, reload }
}
