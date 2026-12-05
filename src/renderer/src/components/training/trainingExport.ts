import { useSyncExternalStore } from 'react'
import type {
  TrainingExportOptions,
  TrainingExportProgress,
  TrainingExportResult
} from '@shared/ipc'

/**
 * Exporting a training dataset. It outlives the Training data dialog: an export
 * can take a while, and the dialog can close and open again while it runs.
 */
export interface TrainingExportState {
  running: boolean
  /** How it's going, once the export first says. */
  progress: TrainingExportProgress | null
  /** What the last export wrote. */
  result: TrainingExportResult | null
  /** Why the last export failed. */
  error: string | null
  /** The last export was for a student model. */
  forStudent: boolean
}

const IDLE: TrainingExportState = {
  running: false,
  progress: null,
  result: null,
  error: null,
  forStudent: false
}
let state = IDLE
const listeners = new Set<() => void>()

function update(next: Partial<TrainingExportState>): void {
  state = { ...state, ...next }
  listeners.forEach((listener) => listener())
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useTrainingExport(): TrainingExportState {
  return useSyncExternalStore(subscribe, () => state)
}

/** Export a dataset as `options` describe it; `useTrainingExport` follows it. */
export async function startTrainingExport(options: TrainingExportOptions): Promise<void> {
  if (state.running) return
  update({ ...IDLE, running: true, forStudent: Boolean(options.student) })
  const stop = window.api.training.onExportProgress((progress) => update({ progress }))
  try {
    update({ result: await window.api.training.export(options) })
  } catch (e) {
    update({ error: e instanceof Error ? e.message : String(e) })
  } finally {
    stop()
    update({ running: false })
  }
}

/** Forget the last export's result or error, as deleting the recordings does. */
export function clearTrainingExport(): void {
  if (!state.running) update(IDLE)
}
