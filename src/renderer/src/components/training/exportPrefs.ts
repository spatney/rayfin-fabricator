import type { TrainingHistory, TrainingModelStats } from '@shared/ipc'

/** Shares of chats an export can hold out for evaluation, in percent. */
export const EVAL_SHARES = [0, 5, 10, 20]
/** Longest-example limits an export offers, in tokens; 0 is none. */
export const TOKEN_LIMITS = [32_000, 64_000, 128_000, 256_000, 0]

const PREFS_KEY = 'fabricator.trainingExport'
const HISTORIES: readonly TrainingHistory[] = ['brief', 'full', 'none']

/** The export choices last made in Training data, for the next export. */
export interface ExportPrefs {
  /**
   * Teachers as picked, kept as changes to the default (every model but those
   * of servers you run), so models recorded since get the default.
   */
  teachersOff: string[]
  /** Models of servers you run that you picked as teachers. */
  teachersOn: string[]
  /** The student's model id; '' for none. */
  student: string
  onlyGood: boolean
  history: TrainingHistory
  reasoning: boolean
  mask: boolean
  skipWorkIq: boolean
  skipImages: boolean
  evalPercent: number
  maxTokens: number
}

export const DEFAULT_EXPORT_PREFS: ExportPrefs = {
  teachersOff: [],
  teachersOn: [],
  student: '',
  onlyGood: false,
  history: 'brief',
  reasoning: true,
  mask: true,
  skipWorkIq: true,
  skipImages: true,
  evalPercent: 10,
  maxTokens: 128_000
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

function flag(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

export function loadExportPrefs(): ExportPrefs {
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Partial<ExportPrefs>
    const d = DEFAULT_EXPORT_PREFS
    return {
      teachersOff: strings(saved.teachersOff),
      teachersOn: strings(saved.teachersOn),
      student: typeof saved.student === 'string' ? saved.student : d.student,
      onlyGood: flag(saved.onlyGood, d.onlyGood),
      history: HISTORIES.includes(saved.history as TrainingHistory)
        ? (saved.history as TrainingHistory)
        : d.history,
      reasoning: flag(saved.reasoning, d.reasoning),
      mask: flag(saved.mask, d.mask),
      skipWorkIq: flag(saved.skipWorkIq, d.skipWorkIq),
      skipImages: flag(saved.skipImages, d.skipImages),
      evalPercent: EVAL_SHARES.includes(saved.evalPercent as number)
        ? (saved.evalPercent as number)
        : d.evalPercent,
      maxTokens: TOKEN_LIMITS.includes(saved.maxTokens as number)
        ? (saved.maxTokens as number)
        : d.maxTokens
    }
  } catch {
    return DEFAULT_EXPORT_PREFS
  }
}

export function saveExportPrefs(prefs: ExportPrefs): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
  } catch {
    // Storage full or unavailable: the choices last only as long as the dialog.
  }
}

/** The teachers `prefs` pick among the recorded models. */
export function pickedTeachers(models: TrainingModelStats[], prefs: ExportPrefs): string[] {
  return models
    .filter((m) =>
      m.local ? prefs.teachersOn.includes(m.model) : !prefs.teachersOff.includes(m.model)
    )
    .map((m) => m.model)
}

/** `prefs` with `model` picked as a teacher or not. */
export function withTeacher(
  prefs: ExportPrefs,
  model: TrainingModelStats,
  on: boolean
): ExportPrefs {
  const without = (list: string[]): string[] => list.filter((id) => id !== model.model)
  return model.local
    ? {
        ...prefs,
        teachersOn: on ? [...without(prefs.teachersOn), model.model] : without(prefs.teachersOn)
      }
    : {
        ...prefs,
        teachersOff: on ? without(prefs.teachersOff) : [...without(prefs.teachersOff), model.model]
      }
}
