/**
 * Renderer-side implementation of {@link RayfinStudioApi}, backed by Tauri.
 *
 * This replaces the Electron `preload` contextBridge. Each method calls a Rust
 * `#[tauri::command]` via `invoke(...)`; the two streaming channels (`proc:log`,
 * `chat:event`) are delivered as Tauri events via `listen(...)`.
 *
 * Tauri convention: command arguments are passed as a JSON object with camelCase
 * keys, which Tauri maps to the Rust command's snake_case parameters.
 */
import { Channel, invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { serializePreviewMutations } from './previewSurface'
import { isMac } from './platform'
import {
  IpcChannels,
  type AdvisorModelChoice,
  type AppIconImage,
  type AppProgressEvent,
  type AppSettings,
  type AuthProvider,
  type ByokGatewayOptions,
  type AdvisorEventEnvelope,
  type AdvisorFinding,
  type AppSnapshot,
  type AdvisorRunRequest,
  type AdvisorUiState,
  type AskEventEnvelope,
  type AskIndexStatus,
  type AskPrepared,
  type ChatEventEnvelope,
  type ChatMessage,
  type ChatMode,
  type ChatOptions,
  type ChatPluginId,
  type CreateProjectInput,
  type CustomSkillSaveInput,
  type DevStateEvent,
  type HelpEventEnvelope,
  type LocalIdentityRequest,
  type LocalLogEvent,
  type LocalStartOptions,
  type LocalStatus,
  type McpServerInput,
  type PreviewBounds,
  type PreviewNavState,
  type PreviewAgentEvent,
  type ProcLogEvent,
  type DeleteProgressEvent,
  type ExportOptions,
  type FileDropEvent,
  type FoundryTryRequest,
  type GithubRepoRequest,
  type RayfinStudioApi,
  type SecurityEventEnvelope,
  type SupportingWorkspace,
  type TeamCreateRequest,
  type TeamDiagnoseRequest,
  type TeamDiagnosisEnvelope,
  type TeamProgressEvent,
  type TeamResourceRequest,
  type TeamRunner,
  type TerminalEvent,
  type TerminalSpawnRequest,
  type ToolId,
  type ToolImportInput,
  type ToolMakerEvent,
  type TrainingBackfillProgress,
  type TrainingExportOptions,
  type TrainingExportProgress,
  type TrainingRating,
  type TurnFiles,
  type UpdateProgress,
  type ZipProgressEvent
} from '@shared/ipc'
import type { PickCommand, PickLocateTarget, PickSetOptions } from '@shared/pick'
import type { KaizenEventEnvelope } from '@shared/kaizen'
import type { PipelineCheck, ProjectRun } from '@shared/pipelines'
import { toLocalBackendError } from './localBackend'

/** Subscribe to a Tauri event, returning a synchronous unsubscribe function. */
function subscribe<T>(name: string, cb: (payload: T) => void): () => void {
  let unlisten: UnlistenFn | undefined
  let cancelled = false
  void listen<T>(name, (event) => cb(event.payload)).then((fn) => {
    if (cancelled) fn()
    else unlisten = fn
  })
  return () => {
    cancelled = true
    unlisten?.()
    unlisten = undefined
  }
}

/**
 * Where a drag from the OS is, in the page's coordinates. Windows reports it in
 * physical pixels; macOS already in points, which the page uses as they are.
 */
function dropPoint(position: { x: number; y: number }): { x: number; y: number } {
  const scale = isMac() ? 1 : window.devicePixelRatio || 1
  return { x: position.x / scale, y: position.y / scale }
}

/** Files and folders dragged onto the window from the OS, through the webview's drop handler. */
function subscribeFileDrop(cb: (event: FileDropEvent) => void): () => void {
  let unlisten: UnlistenFn | undefined
  let cancelled = false
  void getCurrentWebview()
    .onDragDropEvent(({ payload }) => {
      if (payload.type === 'leave') cb({ type: 'leave', paths: [], point: null })
      else
        cb({
          type: payload.type,
          paths: payload.type === 'over' ? [] : payload.paths,
          point: dropPoint(payload.position)
        })
    })
    .then((fn) => {
      if (cancelled) fn()
      else unlisten = fn
    })
  return () => {
    cancelled = true
    unlisten?.()
    unlisten = undefined
  }
}

/** A one-off Advisor run's model, as command arguments (blank parts left out). */
function modelChoiceArgs(choice?: AdvisorModelChoice): AdvisorModelChoice {
  return {
    model: choice?.model || undefined,
    effort: choice?.effort || undefined,
    autoTier: choice?.autoTier || undefined,
    contextTier: choice?.contextTier || undefined
  }
}

/** Invoke a local backend command; a rejection becomes a `LocalBackendError`. */
function localInvoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  return invoke<T>(command, args).catch((reason: unknown) => {
    throw toLocalBackendError(reason)
  })
}

/** Bytes the core sent as base64, which crosses the IPC much faster than raw bytes. */
function fromBase64(text: string): ArrayBuffer {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes.buffer
}

export const api: RayfinStudioApi = {
  ping: () => invoke('ping'),
  getVersions: () => invoke('get_versions'),
  openExternal: (url: string) => invoke('open_external', { url }),
  openLogs: () => invoke('open_logs'),
  diagnostics: {
    export: () => invoke('diagnostics_export'),
    record: (report) =>
      invoke('diagnostics_record', {
        level: report.level,
        area: report.area,
        event: report.event,
        surface: report.surface,
        message: report.message,
        operation: report.operation,
        detail: report.detail,
        projectId: report.projectId,
        dev: report.dev
      })
  },
  openInEditor: (id: string) => invoke('open_in_editor', { id }),
  relaunch: () => invoke('relaunch'),
  revealWindow: (background?: string) => invoke('window_reveal', { background: background ?? null }),
  onFileDrop: subscribeFileDrop,

  updates: {
    check: () => invoke('update_check'),
    download: () => invoke('update_download'),
    install: () => invoke('update_install'),
    waitsFor: () => invoke('update_waits_for'),
    onProgress: (cb: (progress: UpdateProgress) => void) =>
      subscribe<UpdateProgress>(IpcChannels.updateProgress, cb)
  },

  doctor: {
    check: () => invoke('doctor_check'),
    install: (id: ToolId) => invoke('doctor_install', { id }),
    installAll: () => invoke('doctor_install_all')
  },

  auth: {
    status: () => invoke('auth_status'),
    check: (providers: AuthProvider[]) => invoke('auth_check', { providers }),
    loginCopilot: (host?: string) => invoke('auth_login_copilot', { host }),
    loginRayfin: (tenant?: string, projectId?: string) =>
      invoke('auth_login_rayfin', { tenant, projectId }),
    refreshRayfin: (projectId: string, tenant?: string) =>
      invoke('auth_refresh_rayfin', { projectId, tenant }),
    loginAz: (tenant?: string) => invoke('auth_login_az', { tenant }),
    logoutCopilot: () => invoke('auth_logout_copilot'),
    logoutRayfin: () => invoke('auth_logout_rayfin'),
    logoutAz: () => invoke('auth_logout_az')
  },

  accounts: {
    fabric: () => invoke('fabric_accounts'),
    addFabric: (tenant?: string, projectId?: string) =>
      invoke('fabric_add_account', { tenant, projectId }),
    useFabric: (id: string) => invoke('fabric_use_account', { id }),
    signOutFabric: (id: string, projectId?: string) =>
      invoke('fabric_sign_out_account', { id, projectId }),
    azure: () => invoke('azure_accounts'),
    useAzure: (user: string, subscription: string) =>
      invoke('azure_use_account', { user, subscription }),
    signOutAzure: (user: string) => invoke('azure_sign_out_account', { user })
  },

  github: {
    status: (account) => invoke('github_status', { account }),
    login: () => invoke('github_login'),
    accounts: () => invoke('github_accounts'),
    addAccount: (host?: string) => invoke('github_add_account', { host }),
    switchAccount: (login: string) => invoke('github_switch_account', { login }),
    signOutAccount: (login: string) => invoke('github_sign_out_account', { login }),
    listRepos: (account, page) => invoke('github_list_repos', { account, page }),
    owners: (account?: string) => invoke('github_owners', { account }),
    checkRepo: (account: string, owner: string, name: string) =>
      invoke('github_check_repo', { account, owner, name }),
    createRepo: (projectId: string, request: GithubRepoRequest) =>
      invoke('github_create_repo', { id: projectId, request })
  },

  repositories: {
    listAzureRepos: (organization, project, account) => invoke('azure_list_repos', { organization, project, account }),
    clone: (provider, input, options) => invoke('repositories_clone', { provider, input, options }),
    cancelClone: () => invoke('repositories_clone_cancel')
  },

  fabric: {
    listWorkspaces: () => invoke('fabric_workspaces'),
    listCapacities: () => invoke('fabric_capacities'),
    createWorkspace: (name: string, capacityId: string) =>
      invoke('fabric_create_workspace', { name, capacityId }),
    deleteApps: (projectId: string) => invoke('fabric_delete_apps', { projectId }),
    semanticModelSchema: (workspaceId: string, itemId: string) =>
      invoke('fabric_semantic_model_schema', { workspaceId, itemId }),
    projectSemanticModels: (projectId: string) =>
      invoke('fabric_project_semantic_models', { projectId }),
    shareApp: (projectId: string, workspaceId: string, recipients: string[]) =>
      invoke('fabric_share_app', { projectId, workspaceId, recipients }),
    directorySearch: (query: string) => invoke('fabric_directory_search', { query }),
    listWorkspaceModels: (workspaceId: string) =>
      invoke('fabric_list_workspace_models', { workspaceId }),
    listWorkspaceData: (workspaceId: string) =>
      invoke('fabric_list_workspace_data', { workspaceId }),
    checkDeployTarget: (workspaceId: string) => invoke('fabric_check_deploy_target', { workspaceId })
  },

  foundry: {
    resources: (refresh?: boolean) => invoke('foundry_resources', { refresh: refresh ?? false }),
    deployments: (resourceId: string, refresh?: boolean) =>
      invoke('foundry_deployments', { resourceId, refresh: refresh ?? false }),
    access: (resourceId: string) => invoke('foundry_access', { resourceId }),
    grant: (resourceId: string) => invoke('foundry_grant', { resourceId }),
    tryModel: (request: FoundryTryRequest) => invoke('foundry_try', { request }),
    useKey: (projectId: string, resourceId: string) =>
      invoke('foundry_use_key', { projectId, resourceId }),
    publishKey: (projectId: string, secret: string) =>
      invoke('foundry_publish_key', { projectId, secret })
  },

  gallery: {
    list: (refresh?: boolean) => invoke('gallery_list', { refresh: refresh ?? null }),
    status: (apps: Array<{ workspaceId: string; id: string }>) =>
      invoke('gallery_status', { apps }),
    describe: (projectId: string, replace?: boolean) =>
      invoke('gallery_describe', { projectId, replace: replace ?? null }),
    quickLook: {
      show: (url: string, bounds: PreviewBounds) => invoke('quicklook_show', { url, bounds }),
      setBounds: (bounds: PreviewBounds) => invoke('quicklook_set_bounds', { bounds }),
      close: () => invoke('quicklook_close')
    }
  },

  ask: {
    listIndex: () => invoke('ask_index_list'),
    putIndex: (projectId, facts) => invoke('ask_index_put', { projectId, facts }),
    ask: (request) => invoke('ask_ask', { request }),
    cancel: () => invoke('ask_cancel'),
    approve: (approvalId: string, approved: boolean) =>
      invoke('ask_approve', { approvalId, approved }),
    loadHistory: () => invoke('ask_history_load'),
    saveHistory: (data: unknown) => invoke('ask_history_save', { data }),
    clearHistory: (keep?: string[]) => invoke('ask_history_clear', { keep }),
    openMedia: (url: string, reveal: boolean) => invoke('ask_media_open', { url, reveal }),
    pickFiles: () => invoke('ask_files_pick'),
    addFiles: (paths: string[]) => invoke('ask_files_add', { paths }),
    addFileBytes: (name: string, data: string) => invoke('ask_files_add_bytes', { name, data }),
    prepareFile: (id: string, prepared: AskPrepared) =>
      invoke('ask_files_prepare', { id, prepared }),
    removeFiles: (ids: string[]) => invoke('ask_files_remove', { ids }),
    onIndex: (cb: (status: AskIndexStatus) => void) =>
      subscribe<AskIndexStatus>(IpcChannels.askIndex, cb),
    onEvent: (cb: (envelope: AskEventEnvelope) => void) =>
      subscribe<AskEventEnvelope>(IpcChannels.askEvent, cb)
  },

  projects: {
    state: () => invoke('projects_state'),
    communityTemplates: (repoUrl?: string) => invoke('projects_community_templates', { repoUrl }),
    rayfinLines: () => invoke('projects_rayfin_lines'),
    checkName: (name: string, teamWorkspaceId?: string, location?: string) =>
      invoke('projects_check_name', {
        name,
        teamWorkspaceId: teamWorkspaceId ?? null,
        location: location ?? null
      }),
    pickFolder: () => invoke('projects_pick_folder'),
    checkLocation: (path: string) => invoke('projects_check_location', { path }),
    createLocation: (path: string) => invoke('projects_create_location', { path }),
    pickWorkspaceRoot: () => invoke('projects_pick_workspace_root'),
    setWorkspaceRoot: (path: string) => invoke('projects_set_workspace_root', { path }),
    create: (input: CreateProjectInput) => invoke('projects_create', { input }),
    open: (path: string) => invoke('projects_open', { path }),
    selectApps: (id, paths) => invoke('projects_select_apps', { id, paths }),
    ensureDependencies: (id: string) => invoke('projects_prepare_dependencies', { id }),
    setActive: (id: string | null) => invoke('projects_set_active', { id }),
    setPinned: (id: string, pinned: boolean) => invoke('projects_set_pinned', { id, pinned }),
    reveal: (id: string) => invoke('projects_reveal', { id }),
    saveThumbnail: (id: string, image: string) => invoke('projects_thumbnail_save', { id, image }),
    thumbnails: (ids: string[]) => invoke('projects_thumbnails', { ids }),
    rename: (id: string, name: string) => invoke('projects_rename', { id, name }),
    relocate: (id: string, path: string) => invoke('projects_relocate', { id, path }),
    setWorkspace: (id: string, workspace?: string, workspaceName?: string) =>
      invoke('projects_set_workspace', { id, workspace, workspaceName }),
    setPreviewMode: (id: string, mode: string) => invoke('projects_set_preview_mode', { id, mode }),
    remove: (id: string, deleteFiles?: boolean) => invoke('projects_remove', { id, deleteFiles }),
    exportPreview: (id: string) => invoke('projects_export_preview', { id }),
    exportProject: (id: string, options: ExportOptions) =>
      invoke('projects_export', { id, options }),
    exportApp: (id: string, icons: AppIconImage[]) => invoke('projects_export_app', { id, icons }),
    stopExport: (id: string) => invoke('projects_export_stop', { id }),
    revealExport: (path: string) => invoke('projects_export_reveal', { path }),
    pickImport: () => invoke('projects_import_pick'),
    inspectImport: (path: string) => invoke('projects_import_inspect', { path }),
    importProject: (path: string) => invoke('projects_import', { path }),
    openedExports: () => invoke('projects_opened_exports'),
    onExportOpened: (cb: () => void) => subscribe<null>(IpcChannels.exportOpened, () => cb()),
    onZipProgress: (cb: (event: ZipProgressEvent) => void) =>
      subscribe<ZipProgressEvent>(IpcChannels.zipProgress, cb),
    git: {
      status: (id: string) => invoke('projects_git_status', { id }),
      commit: (id: string, message: string) => invoke('projects_git_commit', { id, message }),
      message: (id: string) => invoke('projects_git_message', { id }),
      beforeTurn: (id: string) => invoke('projects_git_before_turn', { id }),
      saveTurn: (id: string, request: string, start?: AppSnapshot) =>
        invoke('projects_git_save_turn', { id, request, start }),
      stoppedTurn: (id: string, start: AppSnapshot) =>
        invoke('projects_git_stopped_turn', { id, start }),
      undoTurn: (id: string, turn: TurnFiles, request: string) =>
        invoke('projects_git_undo_turn', { id, turn, request }),
      head: (id: string) => invoke('projects_git_head', { id }),
      blueprint: (id: string, commit: string) => invoke('projects_git_blueprint', { id, commit }),
      log: (id: string) => invoke('projects_git_log', { id }),
      changes: (id: string, ref: string) => invoke('projects_git_changes', { id, ref }),
      fileDiff: (id: string, ref: string, path: string, oldPath?: string) =>
        invoke('projects_git_file_diff', { id, ref, path, oldPath }),
      compareChanges: (id: string, base: string, target: string) =>
        invoke('projects_git_compare_changes', { id, base, target }),
      compareFileDiff: (id: string, base: string, target: string, path: string, oldPath?: string) =>
        invoke('projects_git_compare_file_diff', { id, base, target, path, oldPath }),
      fileLog: (id: string, path: string) => invoke('projects_git_file_log', { id, path }),
      revert: (id: string, ref: string) => invoke('projects_git_revert', { id, ref }),
      remoteStatus: (id: string) => invoke('projects_git_remote_status', { id }),
      divergence: (id: string) => invoke('projects_git_divergence', { id }),
      pull: (id: string) => invoke('projects_git_pull', { id }),
      push: (id: string) => invoke('projects_git_push', { id }),
      branches: (id: string) => invoke('projects_git_branches', { id }),
      switchBranch: (id: string, branch: string) => invoke('projects_git_switch', { id, branch }),
      mergeLatest: (id: string) => invoke('projects_git_merge_latest', { id }),
      finishMerge: (id: string) => invoke('projects_git_finish_merge', { id }),
      abortMerge: (id: string) => invoke('projects_git_abort_merge', { id })
    },
    files: {
      tree: (id: string) => invoke('projects_files_tree', { id }),
      read: (id: string, path: string) => invoke('projects_files_read', { id, path }),
      listDir: (id: string, path: string) => invoke('projects_files_list_dir', { id, path })
    }
  },

  rayfin: {
    versions: (id: string) => invoke('rayfin_versions', { id }),
    latest: () => invoke('rayfin_latest')
  },

  skills: {
    list: (id: string) => invoke('skills_list', { id }),
    set: (id: string, skillId: string, active: boolean) =>
      invoke('skills_set', { id, skillId, active }),
    source: (id: string, skillId: string) => invoke('skills_source', { id, skillId })
  },

  customSkills: {
    list: () => invoke('custom_skills_list'),
    source: (id: string) => invoke('custom_skills_source', { id }),
    save: (input: CustomSkillSaveInput, projectId: string, toLibrary: boolean) =>
      invoke('custom_skills_save', { projectId, input, toLibrary }),
    pickFolderPreview: () => invoke('custom_skills_pick_folder_preview'),
    pickFilePreview: () => invoke('custom_skills_pick_file_preview'),
    addFromPath: (projectId: string, sourcePath: string, toLibrary: boolean) =>
      invoke('custom_skills_add_from_path', { projectId, sourcePath, toLibrary }),
    promote: (projectId: string, id: string) => invoke('custom_skills_promote', { projectId, id }),
    remove: (id: string) => invoke('custom_skills_remove', { id })
  },

  secrets: {
    list: (projectId: string) => invoke('secrets_list', { projectId }),
    set: (projectId: string, name: string, value: string, description?: string) =>
      invoke('secrets_set', { projectId, name, value, description }),
    remove: (projectId: string, name: string) => invoke('secrets_delete', { projectId, name }),
    declare: (projectId: string, name: string, description?: string) =>
      invoke('secrets_declare', { projectId, name, description })
  },

  advisor: {
    collect: (projectId: string) => invoke('advisor_collect', { projectId }),
    run: (projectId: string, request: AdvisorRunRequest) =>
      invoke('advisor_run', { projectId, request }),
    cancel: (projectId: string) => invoke('advisor_cancel', { projectId }),
    load: (projectId: string) => invoke('advisor_load', { projectId }),
    saveState: (projectId: string, state: AdvisorUiState) =>
      invoke('advisor_save_state', { projectId, state }),
    explain: (projectId: string, explainId: string, finding: AdvisorFinding, choice?: AdvisorModelChoice) =>
      invoke('advisor_explain', { projectId, explainId, finding, ...modelChoiceArgs(choice) }),
    explainCancel: (projectId: string) => invoke('advisor_explain_cancel', { projectId }),
    verify: (projectId: string, verifyId: string, findings: AdvisorFinding[], choice?: AdvisorModelChoice) =>
      invoke('advisor_verify', { projectId, verifyId, findings, ...modelChoiceArgs(choice) }),
    verifyCancel: (projectId: string) => invoke('advisor_verify_cancel', { projectId }),
    onEvent: (cb: (envelope: AdvisorEventEnvelope) => void) =>
      subscribe<AdvisorEventEnvelope>(IpcChannels.advisorEvent, cb)
  },

  help: {
    grounding: () => invoke('help_grounding'),
    prepare: (force?: boolean) => invoke('help_prepare', { force: force ?? false }),
    ask: (request) => invoke('help_ask', { request }),
    cancel: () => invoke('help_cancel'),
    pickPaths: (directory: boolean, title?: string) =>
      invoke('help_pick_paths', { directory, title }),
    loadHistory: () => invoke('help_history_load'),
    saveHistory: (data: unknown) => invoke('help_history_save', { data }),
    clearHistory: () => invoke('help_history_clear'),
    onEvent: (cb: (envelope: HelpEventEnvelope) => void) =>
      subscribe<HelpEventEnvelope>(IpcChannels.helpEvent, cb)
  },

  chat: {
    send: (
      projectId: string,
      turnId: string,
      text: string,
      attachments?: string[],
      mode?: ChatMode
    ) => invoke('chat_send', { projectId, turnId, text, attachments, mode }),
    steer: (projectId: string, text: string, attachments?: string[]) =>
      invoke('chat_steer', { projectId, text, attachments }),
    cancel: (projectId: string) => invoke('chat_cancel', { projectId }),
    reset: (projectId: string) => invoke('chat_reset', { projectId }),
    resolvePlan: (
      projectId: string,
      requestId: string,
      action: string,
      planContent: string,
      feedback?: string
    ) => invoke('chat_resolve_plan', { projectId, requestId, action, planContent, feedback }),
    resolveQuestion: (requestId: string, answer: string, wasFreeform: boolean) =>
      invoke('chat_resolve_question', { requestId, answer, wasFreeform }),
    resolveSupportingReview: (
      projectId: string,
      requestId: string,
      approve: boolean,
      workspace?: SupportingWorkspace,
      allowAll?: boolean
    ) =>
      invoke('chat_resolve_supporting_review', {
        projectId,
        requestId,
        approve,
        workspaceId: workspace?.id,
        workspaceName: workspace?.name,
        allowAll
      }),
    supportingAllowed: (projectId: string) => invoke('chat_supporting_allowed', { projectId }),
    allowSupporting: (projectId: string, allowed: boolean) =>
      invoke('chat_allow_supporting', { projectId, allowed }),
    exportPlan: (suggestedName: string, content: string) =>
      invoke('chat_export_plan', { suggestedName, content }),
    history: (projectId: string) => invoke('chat_history', { projectId }),
    saveHistory: (projectId: string, messages: ChatMessage[]) =>
      invoke('chat_save_history', { projectId, messages }),
    setOptions: (projectId: string, options: ChatOptions) =>
      invoke('chat_set_options', { projectId, options }),
    setPlugin: (projectId: string, plugin: ChatPluginId, on: boolean) =>
      invoke('chat_set_plugin', { projectId, plugin, on }),
    listModels: () => invoke('chat_models'),
    autoTiers: () => invoke('chat_auto_tiers'),
    usage: (projectId: string) => invoke('chat_usage', { projectId }),
    quota: () => invoke('chat_quota'),
    suggest: (projectId: string) => invoke('chat_suggest', { projectId }),
    cancelSuggest: (projectId: string) => invoke('chat_suggest_cancel', { projectId }),
    pickPaths: () => invoke('chat_pick_paths'),
    inspectPaths: (paths: string[]) => invoke('chat_inspect_paths', { paths })
  },

  supportingItems: {
    list: (projectId: string) => invoke('supporting_items_list', { projectId }),
    workspaces: (projectId: string) => invoke('supporting_items_workspaces', { projectId }),
    capacities: (projectId: string) => invoke('supporting_items_capacities', { projectId }),
    createWorkspace: (projectId: string, name: string, capacityId: string) =>
      invoke('supporting_items_create_workspace', { projectId, name, capacityId }),
    schema: (projectId: string, folder: string) =>
      invoke('supporting_items_schema', { projectId, folder }),
    fabric: (projectId: string) => invoke('supporting_items_fabric', { projectId }),
    remove: (projectId: string, key: string, removeFolder: boolean) =>
      invoke('supporting_items_delete', { projectId, key, removeFolder }),
    removeAll: (projectId: string) => invoke('supporting_items_delete_all', { projectId })
  },

  screenshot: {
    save: (dataUrl: string) => invoke('screenshot_save', { dataUrl }),
    read: (path: string) => invoke('screenshot_read', { path }),
    cleanup: (paths: string[]) => invoke('screenshot_cleanup', { paths })
  },

  kaizen: {
    load: (projectId) => invoke('kaizen_load', { projectId }),
    save: (projectId, patch) => invoke('kaizen_save', { projectId, patch }),
    run: (projectId) => invoke('kaizen_run', { projectId }),
    cancel: (projectId) => invoke('kaizen_cancel', { projectId }),
    mark: (projectId, id, status) => invoke('kaizen_mark', { projectId, id, status }),
    seen: (projectId) => invoke('kaizen_seen', { projectId }),
    onEvent: (cb) => subscribe<KaizenEventEnvelope>(IpcChannels.kaizenEvent, cb)
  },

  pipelines: {
    index: (projectId) => invoke('pipeline_index', { projectId }),
    unfinished: () => invoke('pipeline_unfinished'),
    onRun: (cb) => subscribe<ProjectRun>(IpcChannels.pipelineRun, cb),
    look: () => invoke('pipeline_look'),
    changed: (projectId, id) => invoke('pipeline_changed', { projectId, id }),
    startOver: (projectId) => invoke('pipeline_start_over', { projectId }),
    activity: (projectId, id, updatedAt) => invoke('pipeline_activity', { projectId, id, updatedAt }),
    catalog: (projectId) => invoke('pipeline_catalog', { projectId }),
    workspaces: (projectId) => invoke('pipeline_workspaces', { projectId }),
    workspaceApps: (projectId, workspaceId) => invoke('pipeline_workspace_apps', { projectId, workspaceId }),
    select: (projectId, id, revision) => invoke('pipeline_select', { projectId, id, revision }),
    draft: (projectId, requestId, brief) => invoke('pipeline_draft', { projectId, requestId, brief }),
    cancelDraft: (projectId, requestId) => invoke('pipeline_cancel_draft', { projectId, requestId }),
    save: (projectId, entry, revision) => invoke('pipeline_save', { projectId, entry, revision }),
    remove: (projectId, id, revision) => invoke('pipeline_remove', { projectId, id, revision }),
    review: (projectId, plan, fromPublish, replaces, onCheck) =>
      invoke('pipeline_review', {
        projectId, plan, fromPublish, replaces,
        onCheck: new Channel<PipelineCheck>(onCheck)
      }),
    start: (projectId, ticket, allowScripts, replacements, onCheck) =>
      invoke('pipeline_start', {
        projectId, ticket, allowScripts, replacements,
        onCheck: new Channel<PipelineCheck>(onCheck)
      }),
    action: (projectId, id, action, updatedAt, task) =>
      invoke('pipeline_action', { projectId, id, action, updatedAt, task })
  },

  deploy: {
    run: (projectId: string, workspace?: string, itemName?: string) =>
      invoke('deploy_run', { projectId, workspace, itemName }),
    list: (projectId: string) => invoke('deploy_list', { projectId }),
    switch: (projectId: string, workspace: string, byId?: boolean) =>
      invoke('deploy_switch', { projectId, workspace, byId }),
    remove: (projectId: string, workspace: string) =>
      invoke('deploy_remove', { projectId, workspace }),
    setName: (projectId: string, workspaceKey: string, name: string) =>
      invoke('deploy_set_name', { projectId, workspaceKey, name }),
    status: (projectId: string) => invoke('deploy_status', { projectId }),
    hasChanges: (projectId: string) => invoke('deploy_has_changes', { projectId }),
    pending: (projectId: string) => invoke('deploy_pending', { projectId }),
    reconcile: (projectId: string) => invoke('deploy_reconcile', { projectId })
  },

  dev: {
    plan: (projectId: string) => invoke('dev_port_plan', { projectId }),
    start: (projectId: string, port?: number) => invoke('dev_start', { projectId, port }),
    stop: (projectId: string) => invoke('dev_stop', { projectId }),
    supported: (projectId: string) => invoke('dev_supported_cmd', { projectId }),
    freePort: (port: number, pid: number) => invoke('dev_free_port', { port, pid }),
    registerPort: (projectId: string, port: number) => invoke('dev_register_port', { projectId, port }),
    onState: (cb: (event: DevStateEvent) => void) => subscribe<DevStateEvent>(IpcChannels.devState, cb)
  },

  pick: {
    locate: (projectId: string, targets: PickLocateTarget[]) =>
      invoke('pick_locate', { projectId, targets })
  },

  settings: {
    get: () => invoke('settings_get'),
    set: (patch: Partial<AppSettings>) => invoke('settings_set', { patch }),
    systemLanguage: () => invoke('settings_system_language')
  },

  byok: {
    status: () => invoke('byok_status'),
    setKey: (provider: string, key: string) => invoke('byok_set_key', { provider, key }),
    connect: (provider: string, url: string, key?: string, gateway?: ByokGatewayOptions) =>
      invoke('byok_connect', { provider, url, key: key ?? null, gateway: gateway ?? null }),
    refresh: (provider: string) => invoke('byok_refresh', { provider }),
    removeKey: (provider: string) => invoke('byok_remove_key', { provider }),
    setModels: (provider: string, models: string[]) => invoke('byok_set_models', { provider, models })
  },

  mcp: {
    list: () => invoke('mcp_list'),
    save: (server: McpServerInput) => invoke('mcp_save', { server }),
    remove: (id: string) => invoke('mcp_remove', { id }),
    check: (id: string) => invoke('mcp_check', { id })
  },

  toolMaker: {
    make: (runId, input, choice, onEvent) => {
      // A channel of its own: the run's events arrive in order, and only here.
      const events = new Channel<ToolMakerEvent>()
      events.onmessage = onEvent
      return invoke('tool_maker_make', {
        runId,
        input,
        ...modelChoiceArgs(choice),
        onEvent: events
      })
    },
    change: (runId, id, request, choice, onEvent) => {
      const events = new Channel<ToolMakerEvent>()
      events.onmessage = onEvent
      return invoke('tool_maker_change', {
        runId,
        id,
        request,
        ...modelChoiceArgs(choice),
        onEvent: events
      })
    },
    cancel: (runId: string) => invoke('tool_maker_cancel', { runId }),
    code: (id: string) => invoke('tool_maker_code', { id }),
    undo: (id: string) => invoke('tool_maker_undo', { id }),
    reveal: (id: string, what: 'code' | 'try') => invoke('tool_maker_reveal', { id, what }),
    specs: (id: string) => invoke('tool_maker_specs', { id }),
    try: (runId: string, id: string, tool: string, args: Record<string, unknown>) =>
      invoke('tool_maker_try', { runId, id, tool, args }),
    export: (id: string) => invoke('tool_maker_export', { id }),
    pickImport: () => invoke('tool_maker_pick_import'),
    import: (input: ToolImportInput) => invoke('tool_maker_import', { input })
  },

  training: {
    summary: () => invoke('training_summary'),
    ratings: (projectId: string) => invoke('training_ratings', { projectId }),
    rate: (projectId: string, turnId: string, rating: TrainingRating | null) =>
      invoke('training_rate', { projectId, turnId, rating }),
    backfill: () => invoke('training_backfill'),
    cancelBackfill: () => invoke('training_backfill_cancel'),
    onProgress: (cb) => subscribe<TrainingBackfillProgress>(IpcChannels.trainingProgress, cb),
    export: (options: TrainingExportOptions) => invoke('training_export', { options }),
    onExportProgress: (cb) =>
      subscribe<TrainingExportProgress>(IpcChannels.trainingExportProgress, cb),
    deleteAll: () => invoke('training_delete_all'),
    openFolder: () => invoke('training_open_folder')
  },

  preview: {
    ...serializePreviewMutations({
      showUrl: (url: string, bounds: PreviewBounds) => invoke('preview_show_url', { url, bounds }),
      preload: (url: string, bounds: PreviewBounds) => invoke('preview_preload', { url, bounds }),
      navigate: (url: string, bounds: PreviewBounds) => invoke('preview_navigate', { url, bounds }),
      setBounds: (bounds: PreviewBounds) => invoke('preview_set_bounds', { bounds }),
      hide: () => invoke('preview_hide'),
      suppress: (bounds: PreviewBounds) => invoke('preview_suppress', { bounds }),
      reload: () => invoke('preview_reload'),
      back: () => invoke('preview_back'),
      forward: () => invoke('preview_forward')
    }),
    capture: () => invoke('preview_capture'),
    still: () => invoke('preview_still'),
    resetSiteData: () => invoke('preview_reset_site_data'),
    onNavState: (cb: (state: PreviewNavState) => void) =>
      subscribe<PreviewNavState>(IpcChannels.previewNav, cb),
    onAgentPreview: (cb: (event: PreviewAgentEvent) => void) =>
      subscribe<PreviewAgentEvent>(IpcChannels.previewAgent, cb),
    pick: {
      set: (
        armed: boolean,
        on: boolean,
        embedded?: boolean,
        appUrl?: string,
        options?: PickSetOptions
      ) =>
        invoke('preview_pick_set', {
          armed,
          on,
          embedded: embedded ?? false,
          appUrl: appUrl ?? null,
          options: options ?? null
        }),
      poll: (page: string | null, since: number) => invoke('preview_pick_poll', { page, since }),
      command: (command: PickCommand) => invoke('preview_pick_command', { command })
    },
    releaseFocus: () => invoke('preview_release_focus')
  },

  onProcLog: (cb: (event: ProcLogEvent) => void) =>
    subscribe<ProcLogEvent>(IpcChannels.procLog, cb),

  onDeleteProgress: (cb: (event: DeleteProgressEvent) => void) =>
    subscribe<DeleteProgressEvent>(IpcChannels.deleteProgress, cb),

  onChatEvent: (cb: (envelope: ChatEventEnvelope) => void) =>
    subscribe<ChatEventEnvelope>(IpcChannels.chatEvent, cb),

  onAdvisorEvent: (cb: (envelope: AdvisorEventEnvelope) => void) =>
    subscribe<AdvisorEventEnvelope>(IpcChannels.advisorEvent, cb),

  team: {
    envStatus: (account?: string) => invoke('team_env_status', { account }),
    githubSignIn: (signedIn: boolean, deleteRepo?: boolean, account?: string) =>
      invoke('team_github_signin', { signedIn, deleteRepo, account }),
    owners: (account?: string) => invoke('team_owners', { account }),
    repos: (account?: string) => invoke('team_repos', { account }),
    capacities: () => invoke('team_capacities'),
    create: (request: TeamCreateRequest, scope: string) => invoke('team_create', { request, scope }),
    resumeSetup: (workspaceId: string, scope: string, existingClientId?: string) =>
      invoke('team_resume_setup', { workspaceId, scope, existingClientId }),
    abandonPlan: (workspaceId: string) => invoke('team_abandon_plan', { workspaceId }),
    abandonSetup: (workspaceId: string, scope: string) =>
      invoke('team_abandon_setup', { workspaceId, scope }),
    cancel: (key: string) => invoke('team_cancel', { key }),
    joinOptions: (account?: string) => invoke('team_join_options', { account }),
    acceptInvitation: (invitationId: number, repo: string, account?: string) =>
      invoke('team_accept_invitation', { invitationId, repo, account }),
    join: (repo: string, account?: string) => invoke('team_join', { repo, account }),
    detail: (workspaceId: string) => invoke('team_detail', { workspaceId }),
    leave: (workspaceId: string) => invoke('team_leave', { workspaceId }),
    delete: (workspaceId: string, deleteFabric: boolean) =>
      invoke('team_delete', { workspaceId, deleteFabric }),
    openProject: (workspaceId: string, folder: string) =>
      invoke('team_open_project', { workspaceId, folder }),
    createProject: (workspaceId: string, input: CreateProjectInput) =>
      invoke('team_create_project', { workspaceId, input }),
    moveProject: (workspaceId: string, projectId: string) =>
      invoke('team_move_project', { workspaceId, projectId }),
    removeProject: (workspaceId: string, folder: string, deleteApps: boolean) =>
      invoke('team_remove_project', { workspaceId, folder, deleteApps }),
    sync: (projectId: string, message: string) => invoke('team_sync', { projectId, message }),
    status: (projectId: string, refresh: boolean) => invoke('team_status', { projectId, refresh }),
    update: (projectId: string, keepConflicts: boolean) =>
      invoke('team_update', { projectId, keepConflicts }),
    discard: (projectId: string) => invoke('team_discard', { projectId }),
    runLog: (projectId: string, runId: number) => invoke('team_run_log', { projectId, runId }),
    publish: (projectId: string, confirmDataLoss: boolean) =>
      invoke('team_publish', { projectId, confirmDataLoss }),
    reviewRequests: () => invoke('team_review_requests'),
    approve: (workspaceId: string, prNumber: number) =>
      invoke('team_approve', { workspaceId, prNumber }),
    members: (workspaceId: string) => invoke('team_members', { workspaceId }),
    invite: (workspaceId: string, login: string, owner: boolean, email?: string) =>
      invoke('team_invite', { workspaceId, login, owner, email }),
    grantFabricAccess: (workspaceId: string, email: string, login?: string) =>
      invoke('team_grant_fabric_access', { workspaceId, email, login }),
    fabricAccess: (workspaceId: string) => invoke('team_fabric_access', { workspaceId }),
    revokeFabricAccess: (workspaceId: string, principalId: string) =>
      invoke('team_revoke_fabric_access', { workspaceId, principalId }),
    removeMember: (workspaceId: string, login: string, invitationId?: number) =>
      invoke('team_remove_member', { workspaceId, login, invitationId }),
    setRequireReview: (workspaceId: string, require: boolean) =>
      invoke('team_set_require_review', { workspaceId, require }),
    health: (workspaceId: string) => invoke('team_health', { workspaceId }),
    repair: (workspaceId: string, scope: string) => invoke('team_repair', { workspaceId, scope }),
    setAccount: (workspaceId: string, account: string) => invoke('team_set_account', { workspaceId, account }),
    runner: (workspaceId: string) => invoke('team_runner', { workspaceId }),
    setRunner: (workspaceId: string, runner: TeamRunner) => invoke('team_set_runner', { workspaceId, runner }),
    map: (workspaceId: string) => invoke('team_map', { workspaceId }),
    activity: (workspaceId: string) => invoke('team_activity', { workspaceId }),
    diff: (workspaceId: string, folder: string, prNumber?: number) =>
      invoke('team_diff', { workspaceId, folder, prNumber }),
    resources: (workspaceId: string, requests: TeamResourceRequest[]) =>
      invoke('team_resources', { workspaceId, requests }),
    diagnose: (request: TeamDiagnoseRequest) => invoke('team_diagnose', { request }),
    onDiagnosis: (cb: (envelope: TeamDiagnosisEnvelope) => void) =>
      subscribe<TeamDiagnosisEnvelope>(IpcChannels.teamDiagnosis, cb),
    onProgress: (cb: (event: TeamProgressEvent) => void) =>
      subscribe<TeamProgressEvent>(IpcChannels.teamProgress, cb)
  },

  local: {
    start: (projectId: string, options?: LocalStartOptions) =>
      localInvoke('local_start', { projectId, options: options ?? null }),
    stop: (projectId: string) => localInvoke('local_stop', { projectId }),
    restart: (projectId: string, options?: LocalStartOptions) =>
      localInvoke('local_restart', { projectId, options: options ?? null }),
    status: (projectId: string) => localInvoke('local_status', { projectId }),
    logs: (projectId: string, limit?: number) =>
      localInvoke('local_logs', { projectId, limit: limit ?? null }),
    reload: (projectId: string, forceSchema: boolean) =>
      localInvoke('local_reload', { projectId, forceSchema }),
    resetData: (projectId: string) => localInvoke('local_reset_data', { projectId }),
    users: (projectId: string) => localInvoke('local_users', { projectId }),
    addUser: (projectId: string, username: string, password?: string) =>
      localInvoke('local_add_user', { projectId, username, password: password ?? null }),
    deleteUser: (projectId: string, user: string) =>
      localInvoke('local_delete_user', { projectId, user }),
    identity: (projectId: string) => localInvoke('local_identity', { projectId }),
    setIdentity: (projectId: string, identity: LocalIdentityRequest) =>
      localInvoke('local_set_identity', { projectId, identity }),
    entities: (projectId: string) => localInvoke('local_entities', { projectId }),
    rows: (
      projectId: string,
      entity: string,
      offset: number,
      limit: number,
      orderBy?: string,
      desc?: boolean
    ) =>
      localInvoke('local_rows', {
        projectId,
        entity,
        offset,
        limit,
        orderBy: orderBy ?? null,
        desc: desc ?? null
      }),
    clearRows: (projectId: string, entity: string) =>
      localInvoke('local_clear_rows', { projectId, entity }),
    storage: (projectId: string) => localInvoke('local_storage', { projectId }),
    files: (projectId: string, folder: string, offset: number, limit: number) =>
      localInvoke('local_files', { projectId, folder, offset, limit }),
    file: (projectId: string, folder: string, path: string, maxBytes?: number) =>
      localInvoke<string>('local_file', {
        projectId,
        folder,
        path,
        maxBytes: maxBytes ?? null
      }).then(fromBase64),
    saveFile: (projectId: string, folder: string, path: string) =>
      localInvoke('local_save_file', { projectId, folder, path }),
    deleteFile: (projectId: string, folder: string, path: string) =>
      localInvoke('local_delete_file', { projectId, folder, path }),
    clearFiles: (projectId: string, folder: string) =>
      localInvoke('local_clear_files', { projectId, folder }),
    seed: (projectId: string) => localInvoke('local_seed', { projectId }),
    loadSeed: (projectId: string, dryRun?: boolean) =>
      localInvoke('local_load_seed', { projectId, dryRun: dryRun ?? null }),
    saveSeed: (projectId: string) => localInvoke('local_save_seed', { projectId }),
    secrets: (projectId: string) => localInvoke('local_secrets', { projectId }),
    setSecret: (projectId: string, name: string, value: string) =>
      localInvoke('local_set_secret', { projectId, name, value }),
    deleteSecret: (projectId: string, name: string) =>
      localInvoke('local_delete_secret', { projectId, name }),
    stopExternal: (projectId: string, pid: number) =>
      localInvoke('local_stop_external', { projectId, pid }),
    onState: (cb: (status: LocalStatus) => void) =>
      subscribe<LocalStatus>(IpcChannels.localState, cb),
    onLog: (cb: (line: LocalLogEvent) => void) =>
      subscribe<LocalLogEvent>(IpcChannels.localLog, cb),
    installPackages: (projectId: string) => localInvoke('local_install_packages', { projectId }),
    reinstallPackages: (projectId: string) =>
      localInvoke('local_reinstall_packages', { projectId }),
    reportFallback: (
      projectId: string,
      code: 'sdk-unsupported' | 'connector-unsupported',
      reason: string
    ) => localInvoke('local_report_fallback', { projectId, code, reason })
  },

  apps: {
    list: () => invoke('apps_list'),
    open: (key: string) => invoke('apps_open', { key }),
    remove: (key: string) => invoke('apps_remove', { key }),
    onChanged: (cb: () => void) => subscribe<null>(IpcChannels.appsChanged, () => cb()),
    window: () => invoke('apps_window'),
    install: () => invoke('apps_install'),
    run: () => invoke('apps_run'),
    logs: () => invoke('apps_logs'),
    close: () => invoke('apps_close'),
    onState: (cb: (status: LocalStatus) => void) =>
      subscribe<LocalStatus>(IpcChannels.appsState, cb),
    onLog: (cb: (line: LocalLogEvent) => void) => subscribe<LocalLogEvent>(IpcChannels.appsLog, cb),
    onProgress: (cb: (event: AppProgressEvent) => void) =>
      subscribe<AppProgressEvent>(IpcChannels.appsProgress, cb),
    onWindow: (cb: (label: string) => void) => subscribe<string>(IpcChannels.appsWindow, cb)
  },

  security: {
    check: (checkId: string, path: string) => invoke('security_check', { checkId, path }),
    cancel: (checkId: string) => invoke('security_check_cancel', { checkId }),
    onEvent: (cb: (envelope: SecurityEventEnvelope) => void) =>
      subscribe<SecurityEventEnvelope>(IpcChannels.securityEvent, cb)
  },

  terminal: {
    shells: () => invoke('terminal_shells'),
    spawn: (request: TerminalSpawnRequest, onEvent: (event: TerminalEvent) => void) => {
      // A channel of its own: output arrives in order, and only here.
      const events = new Channel<TerminalEvent>()
      events.onmessage = onEvent
      return invoke('terminal_spawn', { ...request, onEvent: events })
    },
    write: (id: string, data: string) => invoke('terminal_write', { id, data }),
    resize: (id: string, cols: number, rows: number) =>
      invoke('terminal_resize', { id, cols, rows }),
    pause: (id: string, paused: boolean) => invoke('terminal_pause', { id, paused }),
    kill: (id: string) => invoke('terminal_kill', { id }),
    killAll: (projectId?: string) => invoke('terminal_kill_all', { projectId })
  }
}

// The renderer talks to the Rust backend exclusively through `window.api`
// (assigned from `api` in `main.tsx`). This global augmentation replaces the
// former Electron `preload` contextBridge type declaration.
declare global {
  interface Window {
    api: RayfinStudioApi
  }
}
