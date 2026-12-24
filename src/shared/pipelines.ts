/** The project file carries only a version and a list of plans. Account bindings, approvals,
 * run state and the user's current app never come from the repository. */
export interface PublishApp {
  workspaceId: string
  itemId: string
}

export interface PublishTarget {
  workspaceId: string
  /** Absent only when requesting a new app. Replacements always pin the actual ID. */
  itemId?: string
  firstPublish?: { workspace: string; name: string; createId?: string }
  parameters?: Record<string, string>
  connections?: Record<string, PublishApp>
}

export interface ReviewedDestination {
  workspaceId: string
  itemId?: string
  workspace: string
  name: string
  operation: 'update' | 'create' | 'replace'
}

export type PipelineStep = { name: string } & (
  | { kind: 'publish'; targets: PublishTarget[]; finishStep: boolean }
  | { kind: 'script'; script: string }
  | { kind: 'pause'; message: string }
  | { kind: 'review'; base: string; check: string; requireApproval: boolean }
  | {
      kind: 'workflow'
      provider: 'github' | 'azure'
      mode: 'start' | 'follow'
      workflow: string
      organization?: string
      project?: string
      inputs?: Record<string, string>
      /** Require a matching GitHub deployment receipt, not just a green workflow. */
      environment?: string
      /** Route this published app through the reviewed workflow rather than direct publish. */
      destination?: PublishApp
    }
)

export interface PublishPipeline {
  id: string
  name: string
  steps: PipelineStep[]
}

export interface SavedPipeline {
  scope: 'private' | 'shared'
  plan: PublishPipeline
}

export interface PublishDestination extends PublishApp {
  name: string
  workspace: string
  active: boolean
  deployedAt?: string
  changes?: number
}

export interface PipelineSource {
  revision: string
  digest: string
  branch: string
  folder: string
  repo?: string
  githubAccount?: string
  dirty: boolean
}

export interface PipelineReview {
  ticket: string
  destinations?: ReviewedDestination[]
  source: PipelineSource
  account?: string
  scripts: Record<string, string>
}

export type PipelineCheck =
  | { phase: 'source' | 'github' | 'account' }
  | { phase: 'destination'; number: number; total: number }

export type PipelinePhase =
  | 'copy'
  | 'install'
  | 'script'
  | 'account'
  | 'destination'
  | 'create'
  | 'publish'
  | 'receipt'
  | 'activate'
  | 'openReview'
  | 'checkReview'
  | 'checks'
  | 'approval'
  | 'merge'
  | 'dispatch'
  | 'findRun'
  | 'trackRun'
  | 'remoteQueued'
  | 'remoteRunning'
  | 'remoteWaiting'
  /** GitHub or Azure DevOps can't be reached. Fabricator keeps trying. */
  | 'reconnect'
  /** A chat turn, or another change to the project, has to end first. */
  | 'waitForProject'

/** Current attempt only. The task index belongs to the requested run revision. */
export interface PipelineActivity {
  index: number
  phase?: PipelinePhase
  log?: string
  rayfin?: string
  stopping: boolean
}

export type PipelineStatus =
  | 'running'
  | 'waiting'
  | 'paused'
  | 'failed'
  | 'uncertain'
  | 'destructive'
  | 'interrupted'
  | 'stopped'
  | 'succeeded'

export interface PipelineTask {
  step: number
  target?: number
  /** `skipped`: whoever runs the plan chose to go on without this destination. */
  status: PipelineStatus | 'queued' | 'skipped'
  revision?: string
  attempts: number
  startedAt?: string
  finishedAt?: string
  phase?: PipelinePhase
  detail?: string
  url?: string
  remoteId?: number
  previewUrl?: string
  log?: string
}

export interface PipelineRun {
  id: string
  destinations?: ReviewedDestination[]
  plan: PublishPipeline
  source: PipelineSource
  account?: string
  startedAt: string
  updatedAt: string
  status: PipelineStatus
  tasks: PipelineTask[]
  merged?: string
  error?: string
}

export interface PipelineIndex {
  error?: string
  saved: SavedPipeline[]
  /** Matching project and GitHub workflow in an existing workspace. */
  bridge?: { base: string; folder: string; requireApproval: boolean }
  /** Personal Publish preference, independent of the app used by preview and Share. */
  selectedId?: string
  activeRoute?: string
  revision: string
  runs: PipelineRun[]
  /** Some earlier runs can't be read, so they aren't in `runs`. */
  unreadable?: boolean
  /** Steps on GitHub and Azure DevOps are on: an experiment. */
  providers: boolean
}

/** A run that's under way or waits for someone, or how one ended, in any project. */
export interface ProjectRun {
  projectId: string
  run: PipelineRun
}

export interface PipelineCatalog {
  targets: PublishDestination[]
  created?: Record<string, PublishApp>
  itemName?: string
  scripts: string[]
  workflows: string[]
  parameters: string[]
  connectors: string[]
  /** Steps on GitHub and Azure DevOps are on: an experiment. */
  providers: boolean
  branch: string
  repo?: string
}

export interface PipelineBrief {
  request: string
  /** Constrain direct publishes to these apps. Resolved to labels before calling Copilot. */
  targets?: PublishTarget[]
  /** Only the conversation in New pipeline, not the app's Build chat. */
  history: { request: string; reply: string }[]
}

export type PipelineDraft =
  | { kind: 'question'; question: string; pick: 'target' | 'script' | 'workflow' | 'mode' | 'text' }
  | { kind: 'proposal'; plan: PublishPipeline; summary: string }

export type RunAction =
  | 'continue'
  | 'retry'
  | 'resume'
  | 'stop'
  /** The rest is about one task. Publish although that deletes data there. */
  | 'force'
  /** Try again what may have worked the last time. */
  | 'again'
  /** It did get published. */
  | 'done'
  /** Go on without this destination. */
  | 'skip'

export interface PipelinesApi {
  index: (projectId: string) => Promise<PipelineIndex>
  /** The runs that are under way or wait for someone, in every project. */
  unfinished: () => Promise<ProjectRun[]>
  /** A run moved on, in any project. */
  onRun: (cb: (change: ProjectRun) => void) => () => void
  /** Ask GitHub and Azure DevOps now about what waits on them. */
  look: () => Promise<void>
  /** Whether the app has changed since the version a run publishes. */
  changed: (projectId: string, id: string) => Promise<boolean>
  /** Go on without the pipelines saved on this computer when they can't be read. */
  startOver: (projectId: string) => Promise<PipelineIndex>
  /** null when history must be refreshed (a transition, or a different worker). */
  activity: (projectId: string, id: string, updatedAt: string) => Promise<PipelineActivity | null>
  catalog: (projectId: string) => Promise<PipelineCatalog>
  workspaces: (projectId: string) => Promise<import('./ipc').FabricWorkspacesResult>
  workspaceApps: (projectId: string, workspaceId: string) => Promise<{ id: string; name: string }[]>
  select: (projectId: string, id: string | null, revision: string) => Promise<PipelineIndex>
  draft: (projectId: string, requestId: string, brief: PipelineBrief) => Promise<PipelineDraft>
  cancelDraft: (projectId: string, requestId: string) => Promise<void>
  save: (projectId: string, entry: SavedPipeline, revision: string) => Promise<PipelineIndex>
  remove: (projectId: string, id: string, revision: string) => Promise<PipelineIndex>
  review: (
    projectId: string,
    plan: PublishPipeline,
    fromPublish: boolean,
    /** The unfinished run that starting this one ends. */
    replaces: string | undefined,
    onCheck: (check: PipelineCheck) => void
  ) => Promise<PipelineReview>
  start: (
    projectId: string,
    ticket: string,
    allowScripts: boolean,
    replacements: PublishApp[],
    onCheck: (check: PipelineCheck) => void
  ) => Promise<PipelineRun>
  action: (
    projectId: string,
    id: string,
    action: RunAction,
    updatedAt: string,
    /** The index of the task it's about. */
    task?: number
  ) => Promise<PipelineRun>
}
