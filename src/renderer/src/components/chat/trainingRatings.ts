import { useCallback, useEffect, useRef, useState } from 'react'
import type { TrainingRating } from '@shared/ipc'

/** The chat's recorded turns: each turn id with its rating, '' for none. */
export type TrainingRatings = Readonly<Record<string, TrainingRating | ''>>

/** When to look again after a turn ends: it's recorded in the background. */
const RECHECK_MS = [1500, 5000]

const NONE: TrainingRatings = {}

/**
 * Collect training data (an experiment): the chat's recorded turns, with how
 * you rated them, and a way to rate one. Empty while the experiment is off.
 * A turn is recorded in the background as it finishes, so the list is read
 * again shortly after each turn ends (`sending` goes false).
 */
export function useTrainingRatings(
  projectId: string,
  on: boolean,
  sending: boolean
): { ratings: TrainingRatings; rate: (turnId: string, rating: TrainingRating | null) => void } {
  const [ratings, setRatings] = useState<TrainingRatings>(NONE)
  const current = useRef(projectId)
  current.current = projectId
  const load = useCallback(() => {
    if (!on) return
    void window.api.training.ratings(projectId).then(
      (next) => {
        if (current.current === projectId) setRatings(next)
      },
      () => {}
    )
  }, [projectId, on])

  useEffect(() => {
    setRatings(NONE)
    load()
  }, [load])

  const wasSending = useRef(sending)
  useEffect(() => {
    const finished = wasSending.current && !sending
    wasSending.current = sending
    if (!finished || !on) return
    const timers = RECHECK_MS.map((ms) => setTimeout(load, ms))
    return () => timers.forEach(clearTimeout)
  }, [sending, on, load])

  const rate = useCallback(
    (turnId: string, rating: TrainingRating | null) => {
      setRatings((prev) => ({ ...prev, [turnId]: rating ?? '' }))
      void window.api.training.rate(projectId, turnId, rating).then(
        (recorded) => {
          if (!recorded) load()
        },
        () => load()
      )
    },
    [projectId, load]
  )

  return { ratings: on ? ratings : NONE, rate }
}
