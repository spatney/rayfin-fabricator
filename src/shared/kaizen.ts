// Kaizen (an experiment): how people use a published app and where it fails,
// and what Copilot suggests to do about it. The shapes match
// src-tauri/src/commands/kaizen/model.rs.
import type { ChatToolCall } from './ipc'

/** What a number is about: the whole app, or one page, event, error or function. */
export type KaizenGroup = 'app' | 'page' | 'event' | 'error' | 'function'
export type KaizenUnit = 'count' | 'percent' | 'ms'

/** One number from the app's telemetry, for this period and the one before. */
export interface KaizenMetric {
  /** `queries.errorRate` for the app's own numbers; others have a hash of what they're about. */
  id: string
  group: KaizenGroup
  /** The page, event, error or function; absent for the app's own numbers. */
  label?: string
  unit: KaizenUnit
  /** Absent when there was nothing to measure, such as the error rate of no queries. */
  now?: number
  before?: number
  /** How many visits had it this period. */
  sessions?: number
}

/** A part of the telemetry. */
export type KaizenSource = 'app' | 'pages' | 'events' | 'errors' | 'logs' | 'functions'

export interface KaizenSignals {
  at: string
  /** How many days a period has. */
  days: number
  metrics: KaizenMetric[]
  /** Nothing was recorded there; the app may not report it. */
  empty: KaizenSource[]
  /** Couldn't be read. */
  unread: KaizenSource[]
}

export type KaizenProblemKind =
  | 'notPublished'
  /** The published app has no telemetry: it's off, or was turned on after the last publish. */
  | 'notEnabled'
  /** Fabric doesn't offer telemetry in the app's workspace. */
  | 'notAvailable'
  | 'signIn'
  | 'denied'
  | 'unreachable'
  | 'spec'
  | 'copilot'
  | 'stopped'
  | 'failed'

export interface KaizenProblem {
  kind: KaizenProblemKind
  detail?: string
}

/** Started by the user, or by the schedule. */
export type KaizenTrigger = 'manual' | 'schedule'

export interface KaizenRun {
  id: string
  at: string
  trigger: KaizenTrigger
  /** `quiet`: nothing notable changed since Copilot last looked, so it wasn't asked. */
  outcome: 'reviewed' | 'quiet' | 'noActivity' | 'failed'
  durationMs: number
  problem?: KaizenProblem
  summary?: string
  /** How many suggestions it added. */
  added: number
  /** What moved since Copilot last looked. */
  changes?: { direction: 'new' | 'up' | 'down'; metric: KaizenMetric; was?: number }[]
}

/** The answer to a question Copilot asked the telemetry. */
export interface KaizenAnswer {
  id: string
  label: string
  kql: string
  columns: string[]
  /** The first rows. */
  rows: string[][]
  /** How many there were. None: nothing was recorded, which only telemetry rests on. */
  total: number
}

export type KaizenEvidence =
  { type: 'metric'; metric: KaizenMetric } | { type: 'answer'; answer: KaizenAnswer }

export type KaizenStatus = 'open' | 'sent' | 'dismissed'

export interface KaizenSuggestion {
  id: string
  /** `telemetry`: something for the app to record, so a later run can tell more. */
  kind: 'fix' | 'improve' | 'feature' | 'telemetry'
  title: string
  why: string
  /** What to change, which is what chat is asked for. */
  change: string
  impact: 'high' | 'medium' | 'low'
  effort: 'small' | 'medium' | 'large'
  evidence: KaizenEvidence[]
  places?: { file: string; line: number; excerpt: string; first: number }[]
  /**
   * The number that should move once it's built, as it was when suggested. For
   * telemetry, the event it adds, which nobody recorded yet.
   */
  watch?: KaizenMetric
  /** That number at the last run, once it was sent to chat. */
  latest?: KaizenMetric
  status: KaizenStatus
  at: string
  /** When a later run found it again. */
  againAt?: string
  /** When it was sent to chat or dismissed. */
  closedAt?: string
}

/** What the app has of what Kaizen needs. */
export interface KaizenSetup {
  /** The Rayfin version the project has installed. */
  rayfin?: string
  rayfinOk: boolean
  /** `rayfin.yml` turns telemetry on. */
  telemetryOn: boolean
  /** The app reports its page views and events. */
  tracksPages: boolean
  published: boolean
}

export const KAIZEN_DAYS = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday'
] as const
export type KaizenDay = (typeof KAIZEN_DAYS)[number]

/** When Kaizen runs by itself. A time without `utc`, its offset in minutes, is this computer's. */
export type KaizenSchedule =
  | { every: 'off' }
  | { every: 'day'; at: string; utc?: number }
  | { every: 'week'; on: KaizenDay; at: string; utc?: number }
  /** One GitHub runs but Kaizen doesn't. */
  | { every: 'other'; text: string }

export interface KaizenSpec {
  path: string
  schedule: KaizenSchedule
  maxSuggestions: number
  instructions: string
  /** Why the file can't be read, when it can't. */
  error?: string
}

export interface KaizenSpecPatch {
  schedule?: KaizenSchedule
  maxSuggestions?: number
  instructions?: string
}

export interface KaizenState {
  setup: KaizenSetup
  spec: KaizenSpec
  /** The newest first. */
  runs: KaizenRun[]
  suggestions: KaizenSuggestion[]
  /** What the telemetry said when it was last read. */
  signals?: KaizenSignals
  running: boolean
  /** When the schedule comes round next. */
  nextRun?: string
  /** Open suggestions the user hasn't seen. */
  unseen: number
  /** The last scheduled run failed, and the user hasn't seen that. */
  unseenProblem: boolean
}

export type KaizenEvent =
  | { type: 'started'; trigger: KaizenTrigger }
  | { type: 'reading'; source: KaizenSource }
  /** Copilot started on the numbers. */
  | { type: 'reviewing' }
  | { type: 'activity'; tool: ChatToolCall }
  | { type: 'suggestion'; suggestion: KaizenSuggestion }
  | { type: 'done'; run: KaizenRun }

export interface KaizenEventEnvelope {
  projectId: string
  event: KaizenEvent
}

/** Every call but `cancel` refuses while `ExperimentFlags.kaizen` is off, and for team apps. */
export interface KaizenApi {
  load: (projectId: string) => Promise<KaizenState>
  /** Change the app's spec. Without a change, only make the file if there's none. */
  save: (projectId: string, patch?: KaizenSpecPatch) => Promise<KaizenState>
  /** Run now. Resolves once the run is over, however it went. */
  run: (projectId: string) => Promise<KaizenState>
  cancel: (projectId: string) => Promise<boolean>
  mark: (projectId: string, id: string, status: KaizenStatus) => Promise<KaizenState>
  /** The user looked: nothing there is new anymore. */
  seen: (projectId: string) => Promise<void>
  /** A run moved on, in any project. */
  onEvent: (cb: (envelope: KaizenEventEnvelope) => void) => () => void
}
