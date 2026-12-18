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
  status: PipelineStatus | 'queued'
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
}

export interface PipelineCatalog {
  targets: PublishDestination[]
  created?: Record<string, PublishApp>
  itemName?: string
  scripts: string[]
  workflows: string[]
  parameters: string[]
  connectors: string[]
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

export type RunAction = 'continue' | 'force' | 'retry' | 'resume' | 'stop'

export interface PipelinesApi {
  index: (projectId: string) => Promise<PipelineIndex>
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
    updatedAt: string
  ) => Promise<PipelineRun>
}
