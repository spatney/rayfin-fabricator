/**
 * Shared contract between the Rust backend and the renderer.
 *
 * Command names, event channel names and the typed surface exposed on
 * `window.api` live here so the Rust `#[tauri::command]`s and the
 * `src/renderer` (DOM) client stay in sync. To add capabilities, extend the
 * `RayfinStudioApi` interface and the `IpcChannels` map together.
 */

import type {
  PickCommand,
  PickLocateResult,
  PickLocateTarget,
  PickSetOptions,
  PickStatus
} from './pick'
import type {
  AdvisorFinding,
  AdvisorLoadResult,
  AdvisorProjectSnapshot,
  AdvisorRuleResult,
  AdvisorRunRequest,
  AdvisorSnapshot,
  AdvisorUiState,
  AdvisorVerdict,
  ChatAdvisorSummary
} from './advisor/types'

export interface AppVersions {
  app: string
  tauri: string
  webview2: string
  /** GitHub Copilot CLI version actually running (self-reported), or null. */
  copilot: string | null
  /**
   * The SDK's pinned bundled CLI version (from the install dir). The CLI
   * self-updates past this, so it can be older than `copilot`; surfaced only
   * to disambiguate the two. Absent when it can't be determined.
   */
  copilotBundled?: string | null
  /**
   * The rayfin-local that runs apps on this computer: the version a local
   * backend reported this session, else the one Fabricator runs reports. Null
   * when neither says.
   */
  rayfinLocal?: string | null
}

/** An available application update (mirrors the Rust `UpdateInfo`). */
export interface AppUpdateInfo {
  /** The available (newer) version. */
  version: string
  /** The currently running app version. */
  currentVersion: string
  /** Release notes / body, when published. */
  notes?: string
  /** Publish date, when present. */
  date?: string
}

/** What has to end before an update can install (mirrors the Rust `WaitsFor`): other Fabricator
 * windows, or a step a publish pipeline runs on this computer. */
export type UpdateWaitsFor = 'windows' | { pipeline: string }

/** Background-download progress for an update (mirrors the Rust `UpdateProgress`). */
export interface UpdateProgress {
  /** Bytes downloaded so far. */
  downloaded: number
  /** Total bytes to download, when the server reports a content length. */
  total?: number
}

/** File-count progress while a project's files are moved to trash (mirrors the Rust `DeleteProgressEvent`). */
export interface DeleteProgressEvent {
  /** Project id being deleted (so the modal can match its own delete). */
  id: string
  /** `'scanning'` while counting files, `'trashing'` while the OS moves them. */
  phase: 'scanning' | 'trashing'
  /** Files counted so far (equals `total` once scanning completes). */
  processed: number
  /** Total files, known once the scan completes. */
  total?: number
}

/* ------------------------------------------------------------------ *
 * Environment doctor
 * ------------------------------------------------------------------ */

export type ToolId = 'node' | 'npm' | 'git' | 'rayfin' | 'copilot' | 'az' | 'gh' | 'rayfin-local'

export interface ToolStatus {
  id: ToolId
  name: string
  found: boolean
  /** True when the version check succeeds and meets any minimum requirement. */
  satisfied: boolean
  version: string | null
  /** The executable was found, but its version check failed. Do not auto-install another copy. */
  checkError?: string
  /** Minimum required version (`major.minor[.patch]`), when version-gated. */
  minVersion?: string | null
  /** Short human guidance shown when the tool is missing. */
  installHint: string
  /** Docs / download URL for tools the app cannot auto-install. */
  installUrl?: string
  /** True when the app can install this tool itself (npm package or winget/brew). */
  autoInstallable: boolean
  /** Whether this tool must be present before the app can be used. */
  required: boolean
}

export interface DoctorReport {
  tools: ToolStatus[]
  /** True when every required tool is present and meets its minimum version. */
  ready: boolean
}

/* ------------------------------------------------------------------ *
 * Authentication
 * ------------------------------------------------------------------ */

export interface CopilotAuthStatus {
  signedIn: boolean
  user?: string
  host?: string
  /** Why authentication could not be verified by the bundled chat engine. */
  error?: string
  /**
   * The user has models of their own that can run (Accounts → Model providers),
   * so Fabricator works without a Copilot sign-in.
   */
  ownModels?: boolean
  /**
   * Renderer-only: not verified yet this session (a background check is still
   * running). Treat the account as unknown, not signed out.
   */
  checking?: boolean
}

export interface RayfinAuthStatus {
  signedIn: boolean
  user?: string
  tenant?: string
  error?: string
  /**
   * Signed in as far as the Rayfin CLI knows, but Fabric couldn't confirm it
   * just now (offline, a timeout, or a check that couldn't run); `error` says why.
   */
  unverified?: boolean
  /** Renderer-only: not verified yet this session (see {@link CopilotAuthStatus.checking}). */
  checking?: boolean
}

export interface AzAuthStatus {
  signedIn: boolean
  user?: string
  tenant?: string
  /** The directory's display name (or default domain) for `tenant`. */
  tenantName?: string
  error?: string
  /** Renderer-only: not verified yet this session (see {@link CopilotAuthStatus.checking}). */
  checking?: boolean
}

export interface AuthStatus {
  copilot: CopilotAuthStatus
  rayfin: RayfinAuthStatus
  az: AzAuthStatus
}

/** A sign-in `auth.check` can verify on its own (`rayfin` is Microsoft Fabric). */
export type AuthProvider = keyof AuthStatus

/* ------------------------------------------------------------------ *
 * GitHub (optional gh CLI: clone-from-GitHub)
 * ------------------------------------------------------------------ */

/** Availability + sign-in state for the optional `gh` CLI. */
export interface GithubStatus {
  /** True when the `gh` binary is on PATH. */
  ghInstalled: boolean
  /** True only after the GitHub API verifies the CLI's active identity. */
  signedIn: boolean
  user?: string
}

/** The GitHub host accounts are on unless they say otherwise. */
export const GITHUB_DEFAULT_HOST = 'github.com'

/** An account the GitHub CLI is signed in to, on github.com or a GitHub Enterprise (`<name>.ghe.com`) host. */
export interface GithubAccount {
  /**
   * How Fabricator refers to it, and what the `account` of other GitHub calls
   * takes: `login` on github.com, `login@host` on a GitHub Enterprise host.
   */
  id: string
  login: string
  /** `github.com`, or the GitHub Enterprise host (`<name>.ghe.com`) it's signed in to. */
  host: string
  /** The CLI's active account on its host. The clone picker can select a different one. */
  active: boolean
  /** Its stored sign-in still works. */
  signedIn: boolean
}

export interface GithubAccountsResult {
  ghInstalled: boolean
  /** Active account first. */
  accounts: GithubAccount[]
  error?: string
}

/** A GitHub repository to create for a project. */
export interface GithubRepoRequest {
  /**
   * The GitHub CLI account that creates it, and that Fabricator then gets and
   * pushes changes as ({@link GithubAccount.id}: `login@host` for GitHub Enterprise).
   */
  account: string
  /** Who owns it: the account itself, or one of its organizations. */
  owner: string
  name: string
  private: boolean
}

export interface GithubRepoResult {
  ok: boolean
  error?: string
  /** The repository's page, such as `https://github.com/contoso/sales` or `https://contoso.ghe.com/contoso/sales`. */
  url?: string
}

/** A Microsoft Fabric account signed in on this computer. */
export interface FabricAccount {
  id: string
  user: string
  tenant?: string
  /** The account deploys, workspace lists, sharing and secrets use. */
  active: boolean
  /** The Rayfin CLI's own sign-in, which `rayfin` in a terminal also uses. */
  shared: boolean
}

export interface FabricAccountsResult {
  /** Active account first. */
  accounts: FabricAccount[]
  /** One OS keychain entry holds every account's tokens (macOS), so signing out of one signs all out. */
  sharedTokenStore: boolean
}

/** An account (a user in a tenant) the Azure CLI is signed in to. */
export interface AzureAccount {
  user: string
  tenant: string
  tenantName?: string
  /** The subscription (or tenant-level entry) that selects it. */
  subscription: string
  /** The Azure CLI's current account, which Fabricator and the terminal use. */
  active: boolean
}

export interface AzureAccountsResult {
  azInstalled: boolean
  /** Active account first. */
  accounts: AzureAccount[]
  error?: string
}

/** The same identifiers as `CloneProvider` in commands/repositories.rs. */
export const CLONE_PROVIDERS = [
  { id: 'github', name: 'GitHub', alias: 'gh' },
  { id: 'azureDevOps', name: 'Azure DevOps', alias: 'ado' }
] as const
export type CloneProvider = (typeof CLONE_PROVIDERS)[number]['id']

export type AzureRepoAccount = Pick<AzureAccount, 'user' | 'tenant' | 'subscription'>
export interface CloneOptions {
  /** A gh account reference. Absent for public GitHub access. */
  account?: string
  /** Absent to use Git's sign-in for Azure Repos. */
  azureAccount?: AzureRepoAccount
  folder?: string
  useExisting?: boolean
}

/** A provider's repository normalized for the clone picker. */
export interface CloneRepo {
  nameWithOwner: string
  name: string
  description?: string
  /** Public, private or internal, as reported by the provider. */
  visibility?: string
  updatedAt?: string
  url?: string
  isPrivate: boolean
  isFork: boolean
  primaryLanguage?: string
}

export interface CloneReposResult {
  ok: boolean
  error?: string
  repos: CloneRepo[]
  hasMore?: boolean
}

/** A checkout awaiting review, or a local folder with several Rayfin apps. */
export interface AppSelection {
  id: string
  root: string
  cloned: boolean
  /** Canonical, credential-free origin when coming from From repo. */
  repository?: string
  /** Paths are relative to root; "." is the top-level app. */
  apps: { path: string; name: string; known: boolean }[]
}

export type OpenFolderResult = ProjectActionResult | { choices: AppSelection }
export interface CloneConflict {
  folder: string
  matching: boolean
  suggestion: string
}
/** A download always stops for app review, even with only one app. */
export type CloneResult =
  | { choices: AppSelection }
  | { conflict: CloneConflict }
  | { ok: false; error: string }
  /** `cancelClone` stopped it, and what it downloaded is gone. */
  | { cancelled: true }

/* ------------------------------------------------------------------ *
 * Team workspaces (experimental; ExperimentFlags.teamWorkspaces)
 *
 * A team workspace is one private GitHub repository holding several Rayfin
 * apps (one per top-level folder). Its pipeline deploys each teammate's
 * preview from pull requests and the published app from `main`, signing in as
 * the workspace's service principal through GitHub OIDC. Team apps never
 * deploy from this computer.
 * ------------------------------------------------------------------ */

/** Workspace-wide settings committed to the repo as `fabricator.workspace.json`. */
export interface TeamManifest {
  schema: number
  name: string
  tenantId: string
  /** Signs in for pushes to main (published apps). */
  deployIdentity: { clientId: string; displayName: string }
  /** Signs in for pull requests (previews only); empty when one identity serves both. */
  previewIdentity?: { clientId: string; displayName: string }
  fabric: {
    production: { id: string; name: string }
    previews: { id: string; name: string }
  }
  settings: { requireReview: boolean }
  templateVersion: number
}

export interface TeamCreateRequest {
  name: string
  /** GitHub account (you or an organization) that owns the repository. */
  owner: string
  ownerIsOrg?: boolean
  capacityId: string
  capacityName?: string
  /** Use an app registration an administrator created (its client ID). */
  existingClientId?: string
  /** The GitHub account to set it up as; the GitHub CLI's active account when absent. */
  account?: string
  /** Where the pipeline runs; absent leaves it to the organization (or GitHub-hosted runners). */
  runner?: TeamRunner
  /**
   * Set up in this repository (`owner/name`), which someone created for the
   * workspace, instead of creating one. It decides the owner.
   */
  existingRepo?: string
}

/** Where a team workspace's pipeline runs. Neither field means GitHub-hosted runners. */
export interface TeamRunner {
  group?: string
  /** A runner needs every label. */
  labels?: string[]
}

/** One `FABRICATOR_RUNS_ON` Actions variable. */
export interface TeamRunnerSource {
  /** As GitHub stores it. */
  value: string
  /** What it means; absent when the pipeline can't use it. */
  runner?: TeamRunner
}

/** Where a team workspace's pipeline runs (owners). */
export interface TeamRunnerInfo {
  ok: boolean
  error?: string
  /** The repository's choice, which wins over the organization's. */
  repository?: TeamRunnerSource
  /** What the organization shares with the repository. */
  organization?: TeamRunnerSource
}

/** A setup or publishing problem, explained in plain language. */
export interface TeamProblem {
  step: string
  message: string
  guidance?: string
  /** Ready-to-send instructions for an administrator. */
  adminNote?: string
  /**
   * 'runner' when no runner ran the pipeline, so the user can choose others;
   * 'sso' when an organization's single sign-on blocked the GitHub CLI's
   * sign-in, so the user can sign in to GitHub again.
   */
  kind?: 'runner' | 'sso'
  /** A page that fixes it, such as the organization's single sign-on. */
  link?: { label: string; url: string }
}

export interface TeamSetupState {
  request: TeamCreateRequest
  completed: string[]
  tenantId?: string
  appId?: string
  appObjectId?: string
  spObjectId?: string
  previewAppId?: string
  previewAppObjectId?: string
  previewSpObjectId?: string
  productionWorkspaceId?: string
  previewsWorkspaceId?: string
  /** 'enforced' when GitHub protects main; 'app' when only Fabricator does. */
  protection?: 'enforced' | 'app'
  /** An existing repository's description before setup changed it. */
  previousDescription?: string
  problem?: TeamProblem
  done: boolean
}

export interface TeamWorkspace {
  id: string
  name: string
  /** `owner/name` on GitHub. */
  repo: string
  defaultBranch: string
  dir: string
  role: 'owner' | 'member' | ''
  addedAt: string
  manifest?: TeamManifest
  /** Present when this computer set the workspace up. */
  setup?: TeamSetupState
  /**
   * The GitHub account Fabricator uses for this workspace, whichever account the
   * GitHub CLI has active. Absent for older workspaces until it's remembered.
   */
  account?: string
}

/** One pipeline deployment of a team app. */
export interface TeamDeployRecord {
  /** `production/<folder>` or `preview/<folder>/<login>`. */
  environment: string
  /** GitHub deployment state: success, failure, error, in_progress, queued, … */
  state: string
  sha?: string
  url?: string
  apiUrl?: string
  portalUrl?: string
  itemId?: string
  workspaceId?: string
  logUrl?: string
  /** e.g. 'data-loss' when a destructive data-model change was refused. */
  reason?: string
  updatedAt?: string
  /** The deployment's public `RAYFIN_PUBLIC_*` settings (for local previews). */
  publicEnv?: Record<string, string>
}

export interface TeamPublishState {
  stage: 'checks' | 'review' | 'merged' | 'deploying' | 'done' | 'failed'
  prNumber?: number
  mergeSha?: string
  error?: string
  dataLoss?: boolean
  runUrl?: string
  runId?: number
  at: string
}

/** Ties a project to its folder in a team workspace. */
export interface TeamBinding {
  workspaceId: string
  folder: string
  worktree: string
  branch?: string
  prNumber?: number
  prUrl?: string
  /** Your personal preview, which the pipeline deploys once your pull request
   *  is ready for review (draft pull requests don't deploy). */
  preview?: TeamDeployRecord
  production?: TeamDeployRecord
  publish?: TeamPublishState
}

export interface TeamRepoProject {
  folder: string
  name: string
  /** Set once the app is open on this computer. */
  projectId?: string
}

export interface TeamWorkspaceDetail {
  ok: boolean
  error?: string
  workspace?: TeamWorkspace
  projects: TeamRepoProject[]
}

export interface TeamEnvStatus {
  enabled: boolean
  ghInstalled: boolean
  ghSignedIn: boolean
  ghUser?: string
  /** GitHub permissions the CLI's sign-in lacks (repo, read:org, workflow). */
  ghMissingScopes: string[]
  /** The sign-in may delete repositories (only abandoning a setup needs it). */
  ghCanDeleteRepos: boolean
  /** Every account the GitHub CLI is signed in to, active first. The `gh*` fields describe the one asked about. */
  ghAccounts: TeamGhAccount[]
  azSignedIn: boolean
  azUser?: string
  azTenant?: string
  error?: string
}

export interface TeamOwner {
  login: string
  isOrg: boolean
  avatarUrl?: string
  /** Whether you can create private repositories in this organization (absent when GitHub doesn't say). */
  canCreate?: boolean
}

export interface TeamOwnersResult {
  ok: boolean
  error?: string
  owners: TeamOwner[]
}

/** A repository a team workspace could be set up in. */
export interface TeamRepoChoice {
  /** `owner/name`. */
  fullName: string
  description?: string
}

export interface TeamReposResult {
  ok: boolean
  error?: string
  repos: TeamRepoChoice[]
}

/** An account the GitHub CLI is signed in to. */
export interface TeamGhAccount {
  login: string
  /** The CLI's active account. */
  active: boolean
  /** Its stored sign-in works. */
  signedIn: boolean
  /** Required GitHub permissions it lacks. */
  missingScopes: string[]
  canDeleteRepos: boolean
}

export interface TeamInvitation {
  id: number
  repo: string
  inviter?: string
  createdAt?: string
  description?: string
  /** The GitHub account the invitation is for. */
  account?: string
}

export interface TeamDiscovered {
  repo: string
  description?: string
  /** The GitHub account that can see it. */
  account?: string
}

export interface TeamJoinOptions {
  ok: boolean
  error?: string
  invitations: TeamInvitation[]
  discovered: TeamDiscovered[]
}

export interface TeamMember {
  login: string
  avatarUrl?: string
  role: 'owner' | 'member'
  pending: boolean
  invitationId?: number
}

export interface TeamMembersResult {
  ok: boolean
  error?: string
  members: TeamMember[]
  /** The user can invite and remove people: GitHub only lets the repository's admins (not Maintain). */
  canManage: boolean
}

/** Someone with access to a team workspace's Fabric apps. */
export interface TeamFabricPerson {
  principalId: string
  name: string
  email?: string
  /** 'User' or 'Group'. */
  kind: string
  /** The workspaces they can reach: 'published apps' and/or 'previews'. */
  access: string[]
  /** The GitHub member they were given access for, when known. */
  member?: string
}

export interface TeamFabricAccess {
  ok: boolean
  error?: string
  people: TeamFabricPerson[]
}

export interface TeamActionResult {
  ok: boolean
  error?: string
  problem?: TeamProblem
  workspace?: TeamWorkspace
  project?: StudioProject
  /** Files changed by both you and a teammate (repo-relative). */
  conflicts?: string[]
  /** The app's npm packages changed (teammates' changes came in, or yours went
   *  away), so the app on this computer needs them installed again. */
  packagesChanged?: boolean
}

/** Something an unfinished setup created, which abandoning it deletes. */
export interface TeamAbandonItem {
  /**
   * What happens to it: deleted (`identity`, `fabric`, `github`, `local`), or
   * kept without what setup added (`trust`: the federated credentials on an app
   * registration you provided; `pipeline`: Fabricator's files and settings in a
   * repository you provided).
   */
  kind: 'identity' | 'trust' | 'fabric' | 'pipeline' | 'github' | 'local'
  /** Client ID, Fabric workspace ID, `owner/name` or folder (as in the setup record). */
  id: string
  name: string
  /** Where to see it (GitHub or the Fabric portal). */
  url?: string
}

/** What abandoning an unfinished setup would delete, looked up live. */
export interface TeamAbandonPlan {
  ok: boolean
  error?: string
  problem?: TeamProblem
  /** In the order they're deleted. */
  items: TeamAbandonItem[]
  /** What stays and why, e.g. an administrator's app registration. */
  kept: string[]
  /** GitHub must allow deleting repositories (`delete_repo`) first. */
  needsDeletePermission: boolean
}

export interface TeamRunStep {
  name: string
  status: string
  conclusion?: string
  startedAt?: string
  completedAt?: string
}

export interface TeamRunStatus {
  id: number
  kind: 'preview' | 'production'
  status: string
  conclusion?: string
  url: string
  sha: string
  steps: TeamRunStep[]
  startedAt?: string
}

export interface TeamPullRequest {
  number: number
  url: string
  draft: boolean
  state: 'open' | 'closed' | 'merged'
  title: string
  author: string
  headSha?: string
  approvals: number
}

/** A team app's working state (app bar Publish control). */
export interface TeamSessionStatus {
  ok: boolean
  error?: string
  branch?: string
  pr?: TeamPullRequest
  /** Saved changes not yet published. */
  unpublished: number
  /** Edits not saved to GitHub yet. */
  dirty: boolean
  /** Teammates' published changes to this app not yet in your branch. */
  behind: number
  /** A merge with teammates' changes is waiting to be resolved. */
  conflicted: boolean
  requireReview: boolean
  /** The pipeline run deploying your preview (a draft's runs deploy nothing, so
   *  they're never here) or, while publishing, the published app. */
  run?: TeamRunStatus
  preview?: TeamDeployRecord
  production?: TeamDeployRecord
  publish?: TeamPublishState
  viewer?: string
}

export interface TeamReviewRequest {
  workspaceId: string
  repo: string
  pr: TeamPullRequest
}

export interface TeamHealthItem {
  id: string
  label: string
  state: 'ok' | 'warn' | 'error' | 'unknown'
  detail?: string
  repairable: boolean
}

export interface TeamHealth {
  ok: boolean
  error?: string
  items: TeamHealthItem[]
}

/** A file a working copy changes, compared with the published version. */
export interface TeamMapFile {
  /** Repository-relative path. */
  path: string
  change: 'added' | 'modified' | 'deleted' | 'renamed'
  additions: number
  deletions: number
}

/** Someone's working copy of a team app: branch, pull request, changes and preview. */
export interface TeamMapCopy {
  branch: string
  /** GitHub login. */
  author: string
  avatarUrl?: string
  mine: boolean
  pr?: TeamPullRequest
  additions: number
  deletions: number
  changedFiles: number
  commits: number
  /** Edits on this computer that aren't saved to GitHub yet. */
  localEdits: boolean
  /** Teammates' published changes not in this copy yet (this computer only). */
  behind?: number
  review?: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | string
  updatedAt?: string
  preview?: TeamDeployRecord
  files: TeamMapFile[]
}

export interface TeamMapApp {
  folder: string
  name: string
  /** On `main`; otherwise it exists only on someone's branch so far. */
  published: boolean
  /** Set when the app is open on this computer. */
  projectId?: string
  production?: TeamDeployRecord
  copies: TeamMapCopy[]
}

export interface TeamMapJob {
  name: string
  /** The app a `Preview <folder>` / `Deploy <folder>` job deploys. */
  folder?: string
  status: string
  conclusion?: string
  startedAt?: string
  completedAt?: string
  url?: string
  steps: TeamRunStep[]
}

/** A run of the workspace's pipeline. */
export interface TeamMapRun {
  id: number
  kind: 'preview' | 'production' | 'verify' | 'manual' | 'other'
  status: string
  conclusion?: string
  url: string
  sha: string
  branch?: string
  title?: string
  actor?: string
  actorAvatar?: string
  prNumber?: number
  startedAt?: string
  updatedAt?: string
  /** Jobs, for runs that haven't finished. */
  jobs: TeamMapJob[]
}

export interface TeamMapMember {
  login: string
  avatarUrl?: string
  role: 'owner' | 'member'
}

/** Everything in a team workspace, for the workspace map. */
export interface TeamMap {
  ok: boolean
  error?: string
  workspace?: TeamWorkspace
  viewer?: string
  apps: TeamMapApp[]
  runs: TeamMapRun[]
  members: TeamMapMember[]
  fetchedAt: string
}

export interface TeamActivity {
  ok: boolean
  error?: string
  runs: TeamMapRun[]
  fetchedAt: string
}

export interface TeamDiffFile {
  path: string
  change: 'added' | 'modified' | 'deleted' | 'renamed'
  additions: number
  deletions: number
  /** Unified-diff hunks; absent for binary or very large files. */
  patch?: string
  truncated: boolean
}

export interface TeamDiff {
  ok: boolean
  error?: string
  files: TeamDiffFile[]
  truncated: boolean
}

/** Which copy of an app to read for the overview's data view. */
export interface TeamResourceRequest {
  folder: string
  /** A working copy's branch on GitHub; omitted for the published app. */
  branch?: string
  /** Your copy on this computer, unsaved edits included. */
  local?: boolean
}

/** One copy of an app's config: rayfin.yml, its data model and its functions' source. */
export interface TeamResourceSource {
  folder: string
  branch?: string
  local: boolean
  ok: boolean
  error?: string
  /** Project-relative path → text. */
  files: Record<string, string>
  /** Some files were left out for size. */
  truncated: boolean
}

export interface TeamResources {
  ok: boolean
  error?: string
  sources: TeamResourceSource[]
}

/** Streamed progress of setup (scope = a caller tag) or publish (scope = project id). */
export interface TeamProgressEvent {
  scope: string
  step: string
  state: 'running' | 'done' | 'error' | 'skipped'
  label: string
  detail?: string
}

/** Which team operation a "Diagnose with Copilot" run is about. */
export type TeamDiagnosisKind = 'setup' | 'health' | 'join' | 'pipeline'

/** "Diagnose with Copilot": what failed and what the user saw. */
export interface TeamDiagnoseRequest {
  /** Caller-owned key: routes `team:diagnosis` events; `team.cancel(diagnosisId)` stops the run. */
  diagnosisId: string
  kind: TeamDiagnosisKind
  workspaceId?: string
  projectId?: string
  /** The repository a join targeted (`owner/name`). */
  repo?: string
  /** The GitHub account a join used (a workspace's own account otherwise). */
  account?: string
  runId?: number
  /** A run or log URL, when the run id isn't known. */
  runUrl?: string
  /** The setup step that failed, when there's no `problem` (a picker error). */
  step?: string
  problem?: TeamProblem
  error?: string
  /** What the owner asked for, when setup stopped before the workspace existed. */
  request?: TeamCreateRequest
  health?: TeamHealthItem[]
}

/** One read-only check a diagnosis ran. */
export interface TeamDiagnosisCheck {
  id: string
  label: string
  /** `failed` means the read itself didn't work (its detail says why). */
  state: 'running' | 'done' | 'failed'
  /** What the check found, exactly as sent to Copilot. */
  detail?: string
}

export interface TeamDiagnosisConclusion {
  summary: string
  area: 'github' | 'entra' | 'fabric' | 'pipeline' | 'app' | 'local' | 'unknown'
  /** The app's code needs a change Copilot can make in the Build chat. */
  fixInChat: boolean
}

export type TeamDiagnosisEvent =
  | { type: 'context'; text: string }
  | { type: 'check'; check: TeamDiagnosisCheck }
  /** `reset` discards the text streamed so far (narration before a check). */
  | { type: 'delta'; text: string; reset?: boolean }
  | { type: 'conclusion'; conclusion: TeamDiagnosisConclusion }
  | { type: 'done'; ok: boolean; error?: string }

export interface TeamDiagnosisEnvelope {
  diagnosisId: string
  event: TeamDiagnosisEvent
}

export interface TeamDiagnosisResult {
  ok: boolean
  error?: string
  /** The Markdown answer. */
  text: string
  /** What was sent to Copilot about the failure. */
  context: string
  checks: TeamDiagnosisCheck[]
  conclusion?: TeamDiagnosisConclusion
}

/** A Fabric workspace the signed-in user can access, with capacity details. */
export interface FabricWorkspace {
  id: string
  displayName: string
  /** Fabric workspace type, e.g. 'Workspace' | 'Personal'. */
  type?: string
  capacityId?: string
  /** Capacity region, when known. */
  region?: string
  /** Capacity SKU, e.g. 'F2', 'FT1', 'P1' (undefined when no capacity). */
  sku?: string
  /** Capacity display name, when known. */
  capacityName?: string
  /**
   * Capacity family inferred from the SKU prefix (F* = fabric, P* = premium).
   * 'unknown' = the workspace is on a dedicated capacity but its SKU isn't
   * visible to the signed-in user (they don't administer that capacity).
   * Without a dedicated capacity, shared workspaces are 'pro'; personal and
   * admin workspaces are 'none'.
   */
  capacityKind: 'fabric' | 'premium' | 'other' | 'none' | 'unknown' | 'pro'
  /**
   * True when a Rayfin app can be created in this workspace — Fabric (F-SKU),
   * Power BI Premium (P-SKU), or 'unknown' (capacity present, SKU not visible)
   * qualify, and 'pro' when the app's Rayfin can publish to a Pro workspace
   * ({@link ProWorkspaces.ready}); the deploy performs the final validation.
   */
  eligible: boolean
}

/** Outcome of listing Fabric workspaces (never throws across IPC). */
export interface FabricWorkspacesResult {
  ok: boolean
  workspaces?: FabricWorkspace[]
  /** True when the failure was a missing/expired Fabric session. */
  needsLogin?: boolean
  error?: string
  /** On a successful listing, whether this app can publish to a Pro workspace. */
  proWorkspaces?: ProWorkspaces
}

/** What publishing to a Pro workspace needs, and whether the app has it. */
export interface ProWorkspaces {
  /** The app's Rayfin CLI is {@link needs} or later, so its Pro workspaces are eligible. */
  ready: boolean
  /** The first Rayfin version that publishes to a Pro workspace, e.g. '2.1.0'. */
  needs: string
  /** The app's Rayfin CLI version, when it's installed. */
  rayfin?: string
  /**
   * What the app uses that Pro workspaces don't support, so publishing it to one
   * will likely fail. Omitted when there's nothing.
   */
  unsupported?: ProUnsupported[]
}

/**
 * Something an app's `rayfin.yml` turns on that Pro workspaces don't support:
 * storage, functions (or dynamic claims, which run on them), or data on MSSQL,
 * since Pro workspaces need `dialect: postgresql`.
 */
export type ProUnsupported = 'storage' | 'functions' | 'mssql'

/** A dedicated capacity the user can create a workspace on. */
export interface FabricCapacity {
  id: string
  displayName: string
  /** SKU, e.g. 'F2', 'P1' (undefined when not visible). */
  sku?: string
  region?: string
  /** F* = fabric, P* (not PP) = premium, PP* = other (PPU, ineligible). */
  kind: 'fabric' | 'premium' | 'other'
  eligible: boolean
}

/** Outcome of listing eligible Fabric capacities (never throws). */
export interface FabricCapacitiesResult {
  ok: boolean
  capacities?: FabricCapacity[]
  needsLogin?: boolean
  error?: string
}

/** Outcome of creating + assigning a new Fabric workspace (never throws). */
export interface FabricCreateWorkspaceResult {
  ok: boolean
  workspaceId?: string
  needsLogin?: boolean
  error?: string
}

/** Outcome of deleting a project's deployed app(s) from Fabric (never throws). */
export interface FabricDeleteResult {
  ok: boolean
  /** Number of Fabric items successfully deleted. */
  deleted: number
  /** Per-deployment failures (the local delete proceeds regardless). */
  failures: Array<{ name: string; error: string }>
  /** True when there was no cached Fabric session to authorize the delete. */
  needsLogin?: boolean
  error?: string
}

/**
 * One semantic-model connection declared in a project's `fabric.yaml` (active
 * profile). `itemId` is the Power BI dataset id. Surfaced to the Share dialog so
 * the user can see which models will be auto-shared.
 */
export interface SemanticModelRef {
  alias: string
  workspaceId: string
  itemId: string
}

/** The outcome of one grant — the app role assignment, or one model share. */
export interface FabricShareGrant {
  ok: boolean
  /** True when the principal already had the access (idempotent no-op). */
  skipped?: boolean
  error?: string
}

/** The outcome of granting Build on one semantic model, with its identity. */
export interface FabricShareModelGrant {
  alias?: string
  itemId?: string
  workspaceId?: string
  ok: boolean
  skipped?: boolean
  error?: string
}

/** Per-recipient share outcome: directory resolution + app + model grants. */
export interface FabricShareRecipientResult {
  email: string
  resolved: boolean
  principalType?: string
  app: FabricShareGrant
  models: FabricShareModelGrant[]
}

/**
 * Outcome of sharing a deployment's app (+ its different-workspace semantic
 * models) with a set of recipients. Never throws across IPC — a global failure
 * (no cached Fabric session / missing Azure CLI) sets `ok:false` with
 * `needsLogin`/`needsAz`/`error`; partial failures are reported per recipient.
 */
export interface FabricShareResult {
  ok: boolean
  recipients: FabricShareRecipientResult[]
  /** True when there was no cached Fabric session (Rayfin re-login needed). */
  needsLogin?: boolean
  /** True when the Azure CLI isn't signed in (needed to resolve recipients). */
  needsAz?: boolean
  error?: string
}

/** One directory person matched by the Share dialog's autocomplete. */
export interface FabricDirectoryPerson {
  id?: string
  displayName?: string
  email?: string
}

/** Outcome of a directory (people) search — powers Share-dialog autocomplete. */
export interface FabricDirectoryResult {
  ok: boolean
  people: FabricDirectoryPerson[]
  /** True when the Azure CLI isn't signed in (autocomplete degrades quietly). */
  needsAz?: boolean
  needsLogin?: boolean
  error?: string
}

/** One semantic model (dataset) in a workspace, for the connect-model picker. */
export interface WorkspaceModel {
  id?: string
  name?: string
  isRefreshable?: boolean
  configuredBy?: string
  webUrl?: string
}

/** Outcome of listing a workspace's semantic models (never throws). */
export interface WorkspaceModelsResult {
  ok: boolean
  models: WorkspaceModel[]
  /** True when there was no cached Fabric session (Rayfin re-login needed). */
  needsLogin?: boolean
  needsAz?: boolean
  error?: string
}

/** Fabric item types an app can add: what a Rayfin connector reads, and data agents. */
export type FabricDataItemType =
  'SemanticModel' | 'Warehouse' | 'SQLDatabase' | 'Lakehouse' | 'DataAgent'

/** One item in a workspace the app can connect to, for Add data and AI. */
export interface WorkspaceDataItem {
  id: string
  name: string
  type: FabricDataItemType
  description?: string
}

/** Outcome of listing the data in a workspace (never throws). */
export interface WorkspaceDataResult {
  ok: boolean
  items: WorkspaceDataItem[]
  /** True when there was no cached Fabric session (Rayfin re-login needed). */
  needsLogin?: boolean
  needsAz?: boolean
  error?: string
}

/** A Microsoft Foundry resource (or an Azure OpenAI one) the Azure CLI's account can see. */
export interface FoundryResource {
  /** Its Azure resource id. */
  id: string
  name: string
  /** `AIServices` (Microsoft Foundry) or `OpenAI` (Azure OpenAI). */
  kind: string
  location: string
  subscriptionId: string
  resourceGroup: string
  /** The OpenAI-compatible base its models answer on, such as `https://contoso.openai.azure.com/`. */
  endpoint: string
  /** The resource takes API keys. */
  keysAllowed: boolean
  /** Under a scope the signed-in account has a role on itself: listed first. */
  yours: boolean
}

export interface FoundryResourcesResult {
  ok: boolean
  azInstalled: boolean
  needsLogin: boolean
  error?: string
  /** The Azure CLI account the list is for. */
  user?: string
  tenant?: string
  resources: FoundryResource[]
  /** Epoch ms the list was read. */
  readAt: number
}

/** A model deployed on a Foundry resource. */
export interface FoundryDeployment {
  /** What a call passes as `model`. */
  name: string
  /** The model it runs, such as `gpt-5.4-mini`. */
  model: string
  version?: string
  /** Who makes the model, as Foundry says (`OpenAI`, `Microsoft`, `Meta`…). */
  format?: string
  /** How it's deployed, such as `GlobalStandard`. */
  sku?: string
  tokensPerMinute?: number
  /** Its capabilities (`chatCompletion`, `responses`, `embeddings`…), sorted. */
  capabilities: string[]
  /** Its `provisioningState`, such as `Succeeded`. */
  state?: string
  createdBy?: string
}

export interface FoundryDeploymentsResult {
  ok: boolean
  needsLogin: boolean
  error?: string
  deployments: FoundryDeployment[]
}

/** What the Azure CLI's account may do with a Foundry resource. */
export interface FoundryAccess {
  ok: boolean
  needsLogin: boolean
  error?: string
  /** Its roles let it call the resource's models. */
  canCall: boolean
  /** It can assign roles on the resource. */
  canGrant: boolean
  /** It can read the resource's keys, and the resource takes them. */
  canUseKey: boolean
  /** The role that calls the models, which Grant me access assigns. */
  role: string
}

export interface FoundryGrantResult {
  ok: boolean
  needsLogin: boolean
  /** It had the role already. */
  already: boolean
  error?: string
}

export interface FoundryTryRequest {
  resourceId: string
  deployment: string
  prompt: string
  kind: 'chat' | 'embeddings'
  format?: string
  /** Call with the resource's key rather than the Azure CLI's sign-in. */
  key: boolean
}

export interface FoundryTryResult {
  ok: boolean
  text?: string
  dimensions?: number
  ms: number
  promptTokens?: number
  completionTokens?: number
  problem?: 'access' | 'signIn' | 'notFound' | 'rateLimited' | 'filtered' | 'keysOff' | 'other'
  error?: string
  retryAfter?: number
}

export interface FoundryKeyResult {
  ok: boolean
  /** The secret's name: functions read it as `ctx.Secrets.<name>`. */
  secret?: string
  /** The key is the secret's value on this computer. */
  local: boolean
  /** The key is the secret's value on the published app. */
  published: boolean
  publishedError?: string
  needsLogin: boolean
  error?: string
}

/** One table in a semantic model's schema (a node in the Model-tab diagram). */
export interface SemanticTable {
  name?: string
  description?: string
  isHidden: boolean
  storageMode?: string
}

/** One column on a semantic-model table; `expression` is set only for a calculated column. */
export interface SemanticColumn {
  table?: string
  name?: string
  dataType?: string
  isHidden: boolean
  isKey: boolean
  dataCategory?: string
  formatString?: string
  displayFolder?: string
  expression?: string
}

/** One measure on a semantic-model table (its DAX `expression` is shown on click). */
export interface SemanticMeasure {
  table?: string
  name?: string
  expression?: string
  dataType?: string
  formatString?: string
  displayFolder?: string
  description?: string
  isHidden: boolean
}

/** One relationship (an edge) with cardinality, cross-filter direction and active state. */
export interface SemanticRelationship {
  name?: string
  fromTable?: string
  fromColumn?: string
  /** 'One' | 'Many' (as reported by INFO.VIEW.RELATIONSHIPS). */
  fromCardinality?: string
  toTable?: string
  toColumn?: string
  toCardinality?: string
  isActive: boolean
  /** 'OneDirection' | 'BothDirections' | 'Automatic'. */
  crossFilter?: string
}

/**
 * Outcome of reading a semantic model's schema for the Model-tab diagram (never
 * throws across IPC). The schema is queried live from Fabric with the Azure CLI
 * Power BI token (like `@microsoft/fabric-app-data-cli`), so `needsAz` drives an
 * `az login` CTA, `needsLogin` a Fabric sign-in, and `error` covers the "not
 * deployed / no access" cases.
 */
export interface SemanticSchemaResult {
  ok: boolean
  /** True when at least one table came back. */
  matched: boolean
  /** True when the failure was a missing/expired Fabric session. */
  needsLogin?: boolean
  /** True when the failure was a missing/signed-out Azure CLI. */
  needsAz?: boolean
  error?: string
  workspaceId?: string
  itemId?: string
  tables: SemanticTable[]
  columns: SemanticColumn[]
  measures: SemanticMeasure[]
  relationships: SemanticRelationship[]
  /** Non-fatal notes (e.g. a sub-query that failed while tables succeeded). */
  notes: string[]
}

/* ------------------------------------------------------------------ *
 * Supporting items: the Fabric items an app relies on that aren't part
 * of the Rayfin app, defined in its supporting-items/ folder
 * ------------------------------------------------------------------ */

/** A Fabric workspace, by id and the name Fabricator last saw it with. */
export interface SupportingWorkspace {
  id: string
  name: string
}

/** A workspace a review card offers. */
export interface SupportingWorkspaceChoice extends SupportingWorkspace {
  /** Why lakehouses and notebooks can't go in it: it has no capacity, or its
   *  capacity is paused or holds Power BI items only. */
  unusable?: 'none' | 'paused' | 'notFabric'
}

/** Where a review card can put an app's supporting items when it has no workspace yet. */
export interface SupportingWorkspaceChoices {
  /** The workspaces the user's apps are published to, most recently opened first. */
  recent: SupportingWorkspaceChoice[]
  /** The rest, by name. */
  others: SupportingWorkspaceChoice[]
}

/** A capacity the app's Fabric account can create a workspace on. */
export interface SupportingCapacity {
  id: string
  displayName: string
  sku?: string
  region?: string
  /** Why a workspace for supporting items can't go on it: it's paused, or it
   *  holds Power BI items only, not lakehouses or notebooks. */
  unusable?: 'paused' | 'notFabric'
}

/** A data source a supporting model's M reads. */
export interface SupportingSource {
  /** 'Snowflake', 'SQL Server', 'Fabric Lakehouse', 'Web'… */
  kind: string
  /** The M function, e.g. `Snowflake.Databases`. */
  function: string
  /** Its first arguments, as text where they could be read. */
  args: string[]
  /** It reads a file or folder on a computer, which Fabric refreshes only through a gateway. */
  local: boolean
  /** The app's supporting item it reads, by name: the lakehouse a Direct Lake model is over. */
  item?: string
}

/** What a supporting model holds, at a glance. */
export interface SupportingSummary {
  tables: number
  columns: number
  measures: number
  relationships: number
  /** 'import' | 'directQuery' | 'directLake' | 'dual' | 'mixed'. */
  storage?: string
  sources: SupportingSource[]
}

/** One difference between the model in Fabric and its definition. */
export interface SupportingChange {
  op: 'added' | 'removed' | 'changed'
  kind:
    'model' | 'table' | 'column' | 'measure' | 'partition' | 'relationship' | 'expression' | 'role'
  /** The table a column, measure or partition belongs to. */
  table?: string
  /** Its name; for a relationship, `From[Col] → To[Col]`. */
  name: string
  /** For a change: the properties that changed, such as `dataType` or `expression`. */
  fields: string[]
}

/**
 * A finding about a supporting model: advisory ones on a review card, such as
 * `one-side-key`, `type-mismatch`, `no-partition`, `local-source` and
 * `both-directions`.
 */
export interface SupportingCheck {
  code: string
  table?: string
  column?: string
  detail?: string
}

/** Something about a supporting item's folder that stops it from being applied. */
export interface SupportingProblem {
  code: string
  file?: string
  line?: number
  table?: string
  column?: string
  detail?: string
}

/** A table a supporting lakehouse loads, on a review card. */
export interface SupportingTableLoad {
  name: string
  /** The file or folder it loads from, from the app's root. */
  source: string
  format: 'csv' | 'parquet'
  files: number
  bytes: number
  /** A CSV file's rows, when they were counted. */
  rows?: number
  /** A CSV file's columns, from its header. */
  columns?: string[]
  /** `load` makes a new table; `reload` replaces what it holds. */
  change: 'load' | 'reload'
  state: 'pending' | 'working' | 'done' | 'failed' | 'skipped'
  /** While it's worked on. */
  phase?: 'uploading' | 'loading'
  error?: string
}

/** Something outside the app a supporting notebook reaches, as its code says. */
export interface SupportingNotebookSource {
  /** 'secret' | 'connection' | 'token' | 'database' | 'storage' | 'lakehouse' (one that isn't the app's) | 'web'. */
  kind: string
  /** The secret's name and vault, the connection's id or name, the token's audience, the host, or the lakehouse's name or id and its workspace. */
  detail: string
  /** Of a lakehouse: the code only writes there. */
  written?: boolean
}

/** A supporting notebook at a glance: where it runs and what it does. */
export interface SupportingNotebook {
  /** The app's lakehouse it runs on, by name. */
  lakehouse: string
  /** Its code cells. */
  cells: number
  /** How many of them are Spark SQL. */
  sqlCells: number
  /** The variables of its parameters cell, which a run can set. */
  parameters?: string[]
  /**
   * The tables of the app's lakehouses its code reads, as far as it says, without the ones it writes itself:
   * `orders` in the lakehouse it runs on, `Bronze.orders` in another.
   */
  reads?: string[]
  /** The tables its code writes or changes, as far as the code says, named the same way. */
  writes?: string[]
  /** It writes others too, whose names are made when it runs. */
  writesMore?: boolean
  /** The tables its code deletes and doesn't write again. */
  deletes?: string[]
  /** It deletes others too, whose names are made when it runs. */
  deletesMore?: boolean
  /** What it reaches outside the app's lakehouses. */
  sources?: SupportingNotebookSource[]
  /** The packages it installs with `%pip install`. */
  installs?: string[]
}

/** One item on a supporting items review card. */
export interface SupportingReviewItem {
  /** Its folder's logical id. */
  key: string
  name: string
  type: string
  /** Its folder from the app's root: `supporting-items/Sales.SemanticModel`. */
  folder: string
  change: 'create' | 'update' | 'refresh' | 'run'
  summary: SupportingSummary
  /** For an update: what changes (at most 60). */
  changes?: SupportingChange[]
  /** How many more changes there are than `changes` lists. */
  moreChanges?: number
  /** For an update: the model in Fabric couldn't be read, so what changes isn't known. */
  changesUnknown?: boolean
  /** Someone changed the item in Fabric since Fabricator last applied it. */
  drift?: boolean
  /** Fabricator created it before, but it's gone from Fabric: it's created again. */
  recreate?: boolean
  checks?: SupportingCheck[]
  /** For a refresh: the folder has changes that aren't in Fabric yet. */
  unapplied?: boolean
  state: 'pending' | 'working' | 'done' | 'failed' | 'skipped'
  /** While a Direct Lake model reads its tables for the first time, or Fabricator
   *  reads why a notebook's run failed from its log. */
  phase?: 'refreshing' | 'diagnosing'
  /** A lakehouse's tables to load. */
  tables?: SupportingTableLoad[]
  /** A notebook: where it runs, what it writes and what it reaches outside the app. */
  notebook?: SupportingNotebook
  /** The values a notebook's run sets, as `name = value`. */
  parameters?: string[]
  /** The tables a notebook's run says it wrote. */
  written?: { name: string; rows?: number }[]
  /** A notebook's run in Fabric, with each cell's output. */
  runUrl?: string
  /** A Direct Lake model: Fabricator refreshes it once it's applied, so it reads its tables. */
  frames?: boolean
  itemId?: string
  /** When its work started (epoch ms). */
  startedAt?: number
  /** When its work ended (epoch ms): how long a notebook's run took. */
  finishedAt?: number
  error?: string
  /** What a failed refresh or run said. */
  errors?: string[]
  /** The line of a notebook's cell its failed run stopped at, as Python said. */
  failedAt?: { line: number; code: string }
  /** The refresh needs the data source's credentials, set in Fabric. */
  needsCredentials?: boolean
  /** Fabricator can't start the refresh with your sign-ins: refresh it in Fabric. */
  refreshInFabric?: boolean
  /** The item in Fabric. */
  url?: string
  /** Its settings in Fabric, where its data source credentials are set. */
  settingsUrl?: string
}

/**
 * A supporting items review card: what Fabricator will change in Fabric once
 * you approve it, then how it went. Each change to it arrives whole.
 */
export interface SupportingReview {
  /** The card's request id, answered with `chat.resolveSupportingReview`. */
  id: string
  /** The app it's for: its picker lists what the app's Fabric account can create items in. */
  projectId?: string
  kind: 'apply' | 'refresh' | 'run'
  state: 'pending' | 'working' | 'done' | 'failed' | 'declined' | 'interrupted'
  /** What Copilot says it's for. */
  reason?: string
  /** The workspace the items are in or go to; none until one is picked. */
  workspace?: SupportingWorkspace
  /** The card asks for a workspace: the app has none yet. */
  pickWorkspace?: boolean
  /** The Fabric account Fabricator creates and changes the items as: the app's. */
  account?: string
  /** The Azure CLI account that uploads lakehouses' files, when it isn't `account`. */
  uploadsAs?: string
  /** Fabricator went ahead without asking: you allowed changes for the rest of the session. */
  allowedInSession?: boolean
  items: SupportingReviewItem[]
  error?: string
}

/** Where a supporting item stands, from the app's files. */
export type SupportingStatus = 'notCreated' | 'applied' | 'changed' | 'removed' | 'unreadable'

/** One supporting item in Blueprint's Supporting items view. */
export interface SupportingListedItem {
  key?: string
  /** Its folder in `supporting-items/`. */
  folder: string
  name: string
  type: string
  status?: SupportingStatus
  itemId?: string
  appliedAt?: string
  summary?: SupportingSummary
  /** Why its folder can't be applied as it is. */
  problems?: SupportingProblem[]
  /** A lakehouse's tables, as its folder lists them. */
  tables?: SupportingListedTable[]
  /** The tables the app's notebooks' runs left in a lakehouse. */
  written?: SupportingListedWritten[]
  /** A notebook: where it runs, what it writes and what it reaches outside the app. */
  notebook?: SupportingNotebook
  url?: string
  settingsUrl?: string
}

/** A table a supporting notebook's run left in a lakehouse, in Blueprint. */
export interface SupportingListedWritten {
  name: string
  /** The notebook whose run left it, by name. */
  notebook: string
  /** When that run ended. */
  writtenAt: string
}

/** A table of a supporting lakehouse, in Blueprint. */
export interface SupportingListedTable {
  name: string
  /** The file or folder it loads from, from the app's root. */
  source: string
  bytes: number
  rows?: number
  /** When Fabricator last loaded it. */
  loadedAt?: string
  /** Its files, or how they're read, changed since it was loaded. */
  changed: boolean
}

/** An app's supporting items. */
export interface SupportingItemsView {
  /** The experiment is on and the app isn't a team app. */
  available: boolean
  /** The app's chat has supporting items on. */
  on: boolean
  /** The workspace the items are in. */
  workspace?: SupportingWorkspace
  /** The workspace new items go to. */
  target?: SupportingWorkspace
  items: SupportingListedItem[]
  /** `supporting-items/applied.json` can't be read. */
  error?: string
}

/** What deleting an app's supporting items from Fabric did, as its project is removed. */
export interface SupportingDeleteAll {
  /** Every supporting item the app created is gone from Fabric. */
  ok: boolean
  /** The app's Fabric account has to sign in again. */
  needsSignIn: boolean
  /** The items Fabric didn't delete, and why. */
  failures: { name: string; error: string }[]
}

/** What Fabric says about a supporting item the app created. */
export interface SupportingFabricState {
  key: string
  /** It's in Fabric; absent when Fabric couldn't say. */
  exists?: boolean
  /** Someone changed it in Fabric since Fabricator last applied it. */
  drift?: boolean
  /** How its latest refresh went: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'notStarted'. */
  refresh?: string
  /** When its latest refresh ended, or started while it runs. */
  refreshedAt?: string
  /** A lakehouse's tables, as Fabric lists them. */
  tables?: string[]
  /**
   * How a notebook's latest run went: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'notStarted' | 'deduped',
   * or 'never' when Fabric has none. Absent when it couldn't say.
   */
  run?: string
  /** When that run ended, or started while it runs. */
  ranAt?: string
  /** That run in Fabric, with each cell's output. */
  runUrl?: string
  /** You have to sign in to Fabric again. */
  needsSignIn: boolean
  error?: string
}

/* ------------------------------------------------------------------ *
 * Long-running / streaming processes (logins, installs, deploys)
 * ------------------------------------------------------------------ */

/** Stable identifiers for streamed process output. */
export type ProcStreamId =
  | 'login:copilot'
  | 'login:rayfin'
  | 'refresh:rayfin'
  | 'login:az'
  | 'logout:copilot'
  | 'logout:rayfin'
  | 'logout:az'
  | 'install:rayfin'
  | 'install:copilot'
  | 'install:node'
  | 'install:git'
  | 'install:gh'
  | 'install:az'
  | 'install:setup'
  | 'create:project'
  | 'clone:project'
  | 'deploy:run'
  | 'dev:run'
  | 'dev:register'

export interface ProcLogEvent {
  channel: ProcStreamId
  stream: 'stdout' | 'stderr' | 'system'
  data: string
}

export interface ProcResult {
  ok: boolean
  exitCode: number | null
  /**
   * User-facing reason the process failed (e.g. the Rayfin CLI's
   * `❌ Login failed: …` output). Present only on failure; absent on success.
   */
  error?: string
}

/** Result of a tool install, including whether the app must relaunch to see it. */
export interface InstallResult extends ProcResult {
  /**
   * True when a system tool (Node/Git) was installed via a package manager. Its
   * new PATH entry is not visible to the already-running process, so the app must
   * relaunch before the tool — and anything that depends on it — can be used.
   */
  requiresRelaunch?: boolean
  /**
   * True when auto-install was unavailable and the official installer was opened
   * in the browser instead; the user finishes manually, then relaunches.
   */
  manual?: boolean
}

/* ------------------------------------------------------------------ *
 * Projects
 * ------------------------------------------------------------------ */

/** One template entry from a community gallery repo's root `rayfin-template.yml`. */
export interface CommunityTemplate {
  /** Gallery repo URL this is scaffolded from (`npm create @microsoft/rayfin -- -t <repoUrl>`). */
  repoUrl: string
  /** Path within the repo (e.g. `templates/field-technician`). */
  path: string
  /** Template name — passed to `--template-name` to pick it non-interactively. */
  name: string
  /** Human-readable description from the manifest. */
  description: string
}

/** A community template gallery (defaults to microsoft/awesome-rayfin). */
export interface CommunityGallery {
  repoUrl: string
  displayName?: string
  description?: string
  templates: CommunityTemplate[]
}

/** Result of fetching a community gallery (friendly error instead of a throw). */
export interface CommunityGalleryResult {
  ok: boolean
  error?: string
  gallery?: CommunityGallery
}

export interface DeployInfo {
  /** Best URL to load in the preview (hostingUrl → rayfinApiUrl → fabricPortalUrl). */
  url?: string
  /** Rayfin item BaaS endpoint (`deployment.rayfinApiUrl`). */
  apiUrl?: string
  /** Fabric portal deep link for the deployed item. */
  portalUrl?: string
  /** 'deploying' | 'success' | 'error' | 'cancelled'. */
  status?: string
  /** Structured outcome of the last attempt (drives e.g. the workspace prompt). */
  outcome?: DeployOutcome
  /** Error message from the last failed deploy, if any. */
  error?: string
  /** ISO timestamp of the last deploy attempt. */
  at?: string
  /**
   * Git commit (HEAD sha) that was live as of the last successful deploy. Used
   * to detect "drift" — when the project's current code differs from what is
   * actually deployed (e.g. after restoring an older version).
   */
  commit?: string
}

/** Outcome of a Studio-driven `rayfin up`. */
export type DeployOutcome =
  | 'success'
  | 'error'
  | 'cancelled'
  | 'not-signed-in'
  | 'auth-cache-error'
  | 'not-found'
  | 'needs-workspace'
  /** Fabric wouldn't create the app in the workspace: Fabric apps aren't available there. */
  | 'workspace-unsupported'
  /** The app is live, but Fabric didn't take one of its connectors. */
  | 'not-ready'

/**
 * A workspace Fabric wouldn't create an app in ("The feature is not available"),
 * as far as Fabric described it. Its capacity's region is the usual reason:
 * Fabric apps aren't in every region.
 */
export interface UnsupportedWorkspace {
  id: string
  name?: string
  /** Its capacity's region, e.g. "UK South". */
  region?: string
  capacityId?: string
}

export interface DeployResult {
  ok: boolean
  outcome: DeployOutcome
  /** Best URL to load in the preview. */
  url?: string
  apiUrl?: string
  portalUrl?: string
  error?: string
  /** Set with `workspace-unsupported`: the workspace Fabric wouldn't create the app in. */
  unsupported?: UnsupportedWorkspace
}

/** Read-only deployment status from `rayfin up status --json`. */
export interface DeployStatus {
  deployed: boolean
  url?: string
  apiUrl?: string
  portalUrl?: string
}

/** What the next deploy would ship (`deploy.pending`). */
export interface PendingChanges {
  /** Something differs from the deployed version (or there's no known one). */
  changed: boolean
  /** How many files differ, when the deployed version is known. */
  files?: number
}

/**
 * Result of starting a project's Vite dev server for the live local preview.
 * `outcome` is `running` (started, or already up), `unsupported`
 * (no locally installed Vite / Node), `port-busy` (every port the
 * app's sign-in accepts is taken; see `conflict`), or `error`.
 */
export interface DevServerResult {
  ok: boolean
  outcome: 'running' | 'unsupported' | 'port-busy' | 'error'
  /** The `localhost` URL Vite is serving on, when it started successfully. */
  url?: string
  error?: string
  conflict?: PortConflict
  /** Team apps on a Fabric backend: the deployment the live preview uses (`production` = the published app). */
  backend?: 'preview' | 'production' | 'none'
}

/** A process listening on a local port the live preview needs. */
export interface PortOccupant {
  pid: number
  /** Executable name, e.g. `node.exe`. */
  name: string
  path?: string
  commandLine?: string
}

/** Another project in this window that holds a port the live preview needs. */
export interface PortHolder {
  projectId: string
  /** The project's name. */
  name: string
  /**
   * `backend`: its local backend, which runs the app on this computer.
   * `preview`: its live preview, which runs while Copilot works on it.
   */
  kind: 'backend' | 'preview'
}

/** Why the live preview can't start on a sign-in-ready port, and the ways out. */
export interface PortConflict {
  /** The preferred registered port that is taken. */
  port: number
  occupant?: PortOccupant
  /** Another project in this window holds `port`. */
  holder?: PortHolder
  /** Fabricator may offer to stop `occupant`. */
  canStop: boolean
  /** The next free port to register instead. */
  suggestedPort?: number
  /** Registering `suggestedPort` pushes rayfin.yml to the Fabric backend first. */
  needsPush: boolean
}

/**
 * Where the live preview can start: a ready `port`, or a `conflict` to resolve.
 * Both are absent when the project can't run a local preview.
 */
export interface DevPortPlan {
  port?: number
  conflict?: PortConflict
}

/** A local preview's server changed on its own (on `dev:state`). */
export interface DevStateEvent {
  projectId: string
  /** `running`: it stopped answering and was started again. `stopped`: it couldn't be. */
  state: 'running' | 'stopped'
  url?: string
  error?: string
}

/** One Fabric deployment recorded for a project (`rayfin up list`). */
export interface FabricDeployment {
  workspaceName: string
  /**
   * Friendly, user-chosen label for this deployment. Rayfin keys deployments by
   * (slugified) workspace name; Studio stores a nicer alias per workspace so
   * users can tell "Production" from "Staging" at a glance.
   */
  name?: string
  /** True for the currently active deployment (the one `rayfin up` targets). */
  active: boolean
  workspaceId?: string
  itemId?: string
  apiUrl?: string
  hostingUrl?: string
  deployedAt?: string
}

/** Reasoning effort levels supported by the Copilot CLI (`--effort`). */
export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/**
 * Composer mode for a chat turn, mirroring the Copilot CLI:
 * - `agent`: today's behaviour — do the work, auto-approving tools.
 * - `plan`: research read-only, then propose a plan for approval before acting.
 * - `autopilot`: run autonomously end-to-end, auto-approving tools.
 */
export type ChatMode = 'agent' | 'plan' | 'autopilot'

/** Durable lifecycle of a Plan-mode artifact in the chat transcript. */
export type ChatPlanPhase =
  | 'researching'
  | 'clarifying'
  | 'drafting'
  | 'review'
  | 'revising'
  | 'executing'
  | 'completed'
  | 'failed'
  | 'interruptedReview'
  | 'interruptedExecution'

/** Status values written by the agent to the session SQL `todos` table. */
export type ChatPlanTodoStatus = 'pending' | 'in_progress' | 'done' | 'blocked'

export interface ChatPlanTodo {
  id: string
  title: string
  description?: string
  status: ChatPlanTodoStatus
}

export interface ChatPlanDependency {
  todoId: string
  dependsOn: string
}

export interface ChatPlanQuestion {
  id: string
  question: string
  choices?: string[]
  allowFreeform: boolean
  state: 'pending' | 'answered' | 'interrupted'
  answer?: string
  wasFreeform?: boolean
}

/**
 * Durable Plan-mode artifact attached to the assistant turn that created it.
 * `liveRequestId` is populated only while this process owns the SDK callback;
 * persisted/reloaded artifacts clear it and use a continuation turn to resume.
 */
export interface ChatPlanArtifact {
  id: string
  phase: ChatPlanPhase
  summary: string
  content: string
  actions: string[]
  recommendedAction: string
  selectedAction?: string
  todos: ChatPlanTodo[]
  dependencies: ChatPlanDependency[]
  questions: ChatPlanQuestion[]
  edited?: boolean
  revisionCount?: number
  error?: string
  liveRequestId?: string
}

/**
 * A Copilot model available to the signed-in user, as reported by the engine
 * (`models.list`). Drives the chat model picker so the choices match each user's
 * plan/policy instead of a hard-coded list. The list also holds the models the
 * user chose on their own provider keys (Your own API keys).
 */
export interface CopilotModel {
  /** Selection id passed to the engine as the model (e.g. "claude-sonnet-4.5",
   *  or "anthropic/claude-sonnet-5-5" for a model on the user's own key). */
  id: string
  /** Human-friendly display name. */
  name: string
  /** Reasoning-effort levels this model supports; empty when it has none. */
  supportedReasoningEfforts: ReasoningEffort[]
  /** The model's default reasoning effort, when it supports configuring one. */
  defaultReasoningEffort?: ReasoningEffort
  /** Copilot's model-picker tier, when it reports one. */
  category?: 'lightweight' | 'versatile' | 'powerful'
  /** Relative cost tier, when Copilot reports one. */
  priceCategory?: 'low' | 'medium' | 'high' | 'very_high'
  /** The model accepts image input (screenshots). */
  vision?: boolean
  /** Who makes the model, for its logo: "Anthropic", "OpenAI", "Google"… */
  vendor?: string
  /** Context windows to choose from, when the model offers more than one. */
  contextTiers?: ContextTierOption[]
  /** Set for a model that runs on the user's own API key. */
  byok?: ByokModelMeta
}

/** A model's context window: its standard one, or a long one some models offer. */
export type ContextTier = 'default' | 'long_context'

/** One context window a model offers, with its size. */
export interface ContextTierOption {
  tier: ContextTier
  /** Total tokens in the window (prompt plus output). */
  tokens: number
}

/** How a model on the user's own API key shows in the model picker. */
export interface ByokModelMeta {
  /** Provider id: "anthropic", "openai", "xai", "google", "openrouter", "ollama" or "custom". */
  provider: string
  /** Provider name, e.g. "Anthropic". */
  providerName: string
  /** Its key is saved (or it needs none), so it can be chosen. */
  ready: boolean
  /** Why it can't be chosen. */
  note?: string
  /**
   * While Copilot isn't signed in, a chat meant for Copilot (on Auto or one of
   * Copilot's models) runs on this model instead.
   */
  standIn?: boolean
}

/** What Auto can optimize for, as Copilot offers it to the account: Copilot
 *  Fusion's effort levels, or "Optimized for" preferences. */
export interface AutoTiers {
  /** The tier Auto uses when none is chosen. */
  defaultTier: string
  tiers: AutoTierOption[]
}

/** One Auto routing preference, e.g. Balance. */
export interface AutoTierOption {
  /** Copilot's id for it ("balance"), sent back unchanged. */
  id: string
  name: string
  description: string
  /** The account can choose it. */
  enabled: boolean
  /** Why it can't be chosen, in Copilot's words. */
  note?: string
  /** One of Copilot Fusion's effort levels: Standard, High or Max. */
  fusion?: boolean
}

/** Preview pane view selection: the direct app URL, or the app embedded in the
 *  Fabric portal shell (`StudioProject.lastDeploy.portalUrl`). */
export type PreviewMode = 'direct' | 'fabric'

/** A project tracked by the app. Source lives in a local git repo on disk. */
export interface StudioProject {
  /** Internal stable id (uuid) used by the app. */
  id: string
  /** Display name (from rayfin/rayfin.yml, falls back to folder name). */
  name: string
  /** Absolute path to the project directory. */
  path: string
  /** Template id the project was scaffolded from, when known. */
  template?: string
  /** ISO timestamp when the project was added to the app. */
  addedAt: string
  /** Most recent deployment metadata. */
  lastDeploy?: DeployInfo
  /** Persisted Copilot CLI session id so chat resumes across restarts. */
  copilotSessionId?: string
  /**
   * Last Fabric workspace target used for deploys (display name, portal URL,
   * or GUID). Remembered after the user picks one so subsequent deploys reuse
   * it without re-prompting.
   */
  workspace?: string
  /**
   * Human-friendly label for {@link workspace} (e.g. the workspace display
   * name) when it was chosen from the picker. `workspace` itself may be a GUID;
   * this drives the chip label without re-querying Fabric.
   */
  workspaceName?: string
  /**
   * Friendly, user-chosen names for this project's deployments, keyed by the
   * Fabric workspace GUID (falling back to the slugified workspace name). Lets
   * users label deployments ("Production", "Staging") independently of the
   * workspace they live in.
   */
  deploymentNames?: Record<string, string>
  /** Copilot model id for this project's chat (`--model`); undefined = auto. */
  model?: string
  /** Copilot reasoning effort for this project's chat (`--effort`). */
  effort?: ReasoningEffort
  /** With Auto, what it optimizes for (an {@link AutoTierOption} id); undefined = Copilot's default. */
  autoTier?: string
  /** With a model that offers several, its context window; undefined = the standard one. */
  contextTier?: ContextTier
  /**
   * The plugins on in this project's chat ({@link ChatPluginId}s, including
   * `mcp:<id>` for an MCP server you added). Each is off until turned on in the
   * chat. May list plugins this version doesn't know.
   */
  plugins?: string[]
  /**
   * Preview pane view selection. `'fabric'` shows the app embedded in the Fabric
   * portal shell ({@link DeployInfo.portalUrl}); absent / `'direct'` shows the
   * direct app URL. Persisted (rather than kept in the renderer alone) so the
   * Fabricator agent's screenshot/navigate tools honour the same view the user
   * is looking at. Honoured only for an app that {@link needsFabricPortal}.
   */
  previewMode?: PreviewMode
  /**
   * The published app works only inside the Fabric portal shell: its
   * `fabric.yaml` declares semantic models (the classic Fabric embed), or its
   * `rayfin.yml` hosts it embedded only. Read from its folder when projects are
   * listed. Only such an app offers the preview's Fabric view, on its published app.
   */
  needsFabricPortal?: boolean
  /**
   * Set when the project lives in a GitHub-backed team workspace (experimental).
   * Team projects are deployed by the workspace's pipeline, never locally.
   */
  team?: TeamBinding
  /**
   * The GitHub CLI account used to create or clone the repository
   * ({@link GithubAccount.id}: `login@host` on a GitHub Enterprise host).
   * Getting and pushing changes use that account, whichever account the
   * GitHub CLI has active.
   */
  githubAccount?: string
  azureRepoAccount?: AzureRepoAccount
  /** True when the folder no longer exists / is no longer a Rayfin project. */
  missing?: boolean
  /** The Rayfin version the project has installed (its CLI's), read when projects are listed. */
  rayfinVersion?: string
  /** When the project was last opened in Fabricator (ISO 8601). */
  lastOpenedAt?: string
  /** Pinned to the top of Home's recent projects. */
  pinned?: boolean
  /**
   * When the project's thumbnail (drawn from its preview) was last saved
   * (RFC 3339), read when projects are listed; absent while it has none. The
   * image itself comes from `projects.thumbnails`.
   */
  thumbnailAt?: string
  /**
   * The app's secrets Fabricator made from a Microsoft Foundry resource's key:
   * secret name → the resource's Azure id.
   */
  foundryKeys?: Record<string, string>
}

export interface ProjectsState {
  /** Folder under which new projects are created. */
  workspaceRoot: string
  /** Currently active project id, or null when none is selected. */
  activeProjectId: string | null
  projects: StudioProject[]
  /** Team workspaces on this computer (empty while the experiment is off). */
  teamWorkspaces?: TeamWorkspace[]
  /** Folders other than the projects folder that new projects went in, most recent first. */
  recentLocations?: string[]
}

export type ThemePreference = 'dark' | 'light' | 'system'

/**
 * A language Fabricator's interface comes in, by its BCP 47 code. English is
 * the source; the others are translations of it. Must match `i18n::LANGUAGES`
 * in Rust and the folders in `src/renderer/src/i18n/locales/`.
 */
export type Language = 'en' | 'es' | 'de' | 'ja' | 'pt-BR'

/** A {@link Language}, or 'system' to follow the computer's language. */
export type LanguagePreference = Language | 'system'

export interface AppSettings {
  /** UI theme; 'system' follows the OS dark/light setting. */
  theme: ThemePreference
  /**
   * The interface's language (Settings → Appearance). Unset or 'system'
   * follows the computer's language when Fabricator comes in it, and English
   * otherwise. Fabricator's own messages from the core follow it too.
   */
  language?: LanguagePreference
  /** UI zoom factor (1 = 100%). Scales the whole interface for large monitors. */
  uiScale?: number
  /** Experimental, opt-in features (off by default). */
  experiments?: ExperimentFlags
  /**
   * Capture full chat diagnostics (prompt/response text + tool I/O) for bug
   * reports. Off by default — only lightweight metadata is captured. Opt-in via
   * Settings → Diagnostics.
   */
  fullDiagnostics?: boolean
  /**
   * How chat turns publish personal apps, set by the published apps panel's
   * "Publish after each chat turn" switch: 'auto' publishes as each turn
   * finishes; 'manual' keeps chat changes on this computer until the user
   * publishes them. The user's choice always wins; unset, turns don't publish
   * (the renderer's `publishesAfterTurn`, the core's `store::is_manual_deploy`).
   * Team apps aren't affected.
   */
  deployMode?: 'auto' | 'manual'
  /**
   * Your own API keys: each provider's models and which of them the model
   * pickers show. Never holds a key (those live in the OS credential store).
   */
  byok?: ByokSettings
  /**
   * The MCP servers you added. Never holds the values of their environment
   * variables or headers.
   */
  mcpServers?: McpServer[]
  /**
   * What a new project's chat starts with (Settings → Chat defaults). Each
   * project's chat keeps its own choice after that. Its time limit applies to
   * every chat.
   */
  chatDefaults?: ChatDefaults
  /**
   * Your own instructions for every app (Settings → Custom instructions), such
   * as "Use the system theme by default." Every Build chat follows them, with
   * Fabricator's own guidance, from its next message. They stay in Fabricator:
   * they're never written into a project. Saving an empty text clears them.
   */
  customInstructions?: string
}

/**
 * The most characters of custom instructions Fabricator keeps, since they go
 * with every message. Must match `agent_skills::CUSTOM_INSTRUCTIONS_MAX` in Rust.
 */
export const CUSTOM_INSTRUCTIONS_MAX = 8000

/**
 * How many hours Copilot can work on one chat message unless Chat defaults
 * says otherwise. Must match `DEFAULT_TURN_HOURS` in Rust.
 */
export const DEFAULT_TURN_HOURS = 5

/** The model and plugins a new project's chat starts with, and how long any chat's messages can run. */
export interface ChatDefaults {
  /** The model's id; absent is Auto. */
  model?: string
  effort?: ReasoningEffort
  /** With Auto, what it optimizes for. */
  autoTier?: string
  contextTier?: ContextTier
  /**
   * The plugins on ({@link ChatPluginId}s, including `mcp:<id>`). A new project
   * gets only the ones chat offers it: Work IQ while its experiment is on, and
   * the MCP servers you still have.
   */
  plugins?: string[]
  /**
   * How many hours Copilot can work on one message before Fabricator stops it,
   * from 1 to 24; absent is {@link DEFAULT_TURN_HOURS}. Unlike the rest, it
   * applies to every chat, not only new projects'.
   */
  turnTimeoutHours?: number
}

/** Saved state of Your own API keys, by provider id. */
export interface ByokSettings {
  providers?: Record<string, ByokProviderSettings>
}

/** One provider: the models its API listed for the key, and the ones shown in the pickers. */
export interface ByokProviderSettings {
  models: ByokModelInfo[]
  /** Provider model ids shown in the model pickers. */
  enabled: string[]
  /** When the key was last checked (ISO 8601). */
  checkedAt?: string
  /** Where a server the user runs is (Ollama, an OpenAI-compatible server). */
  baseUrl?: string
}

/** A model a provider offers to the user's key. */
export interface ByokModelInfo {
  /** The provider's model id (e.g. "claude-sonnet-5-5"). */
  id: string
  name: string
  /** Total context window in tokens. */
  contextWindow: number
  maxPrompt?: number
  maxOutput: number
  vision: boolean
  efforts: ReasoningEffort[]
  defaultEffort?: ReasoningEffort
  /** The same model in Copilot's catalog, whose agent setup the session uses. */
  copilotId?: string
  adaptiveThinking?: string
  /** The provider is retiring it. */
  deprecated: boolean
  /** Suggested when the key is added. */
  recommended: boolean
  /** Seconds since the epoch the provider published it. */
  created: number
}

/**
 * How Fabricator talks to an LLM gateway: the API it serves, the header its key
 * goes in, and the models to offer when it doesn't list them.
 */
export interface ByokGatewayOptions {
  /** An OpenAI-compatible Chat Completions API, or Anthropic's Messages API. */
  api: 'openai' | 'anthropic'
  /**
   * The header the key goes in: "authorization" (as `Bearer <key>`),
   * "x-api-key", "api-key" or another the gateway names. Unset: the API's usual
   * one ("authorization" for OpenAI's, "x-api-key" for Anthropic's).
   */
  keyHeader?: string
  /** Model ids to offer, for a gateway that doesn't list its models. */
  models?: string[]
}

/** One provider in Accounts → Model providers. */
export interface ByokProviderStatus {
  id: string
  name: string
  /** What its models are, e.g. "Claude models". */
  description: string
  /** Where to create a key, or for a provider that takes none, where to get it. */
  keyUrl: string
  /** How keys start, for the input's placeholder (e.g. "sk-ant-"). */
  keyPrefix: string
  /**
   * Where its API is: "fixed", "local" (a server the user runs, such as Ollama,
   * at a default address they can change), "custom" (any OpenAI-compatible
   * server, at the address they give) or "gateway" (an LLM gateway, at the
   * address they give, with its key).
   */
  endpoint: 'fixed' | 'local' | 'custom' | 'gateway'
  /** Whether it takes an API key. */
  keyNeed: 'required' | 'optional' | 'unused'
  hasKey: boolean
  /** Set up: its key is saved, or for a server the user runs, Fabricator reached it. */
  connected: boolean
  /** The address saved for a server the user runs. */
  baseUrl?: string
  /** The address a "local" server has unless the user gives another. */
  defaultBaseUrl?: string
  /** How a "gateway" provider is reached, as last saved. */
  gateway?: ByokGatewayOptions
  models: ByokModelInfo[]
  /** Model ids shown in the model pickers. */
  enabled: string[]
  checkedAt?: string
  /** Why the last check failed, in plain language. */
  error?: string
}

/** Everything Accounts → Model providers shows. */
export interface ByokStatus {
  /** Keys can be stored on this operating system. */
  supported: boolean
  /** Where keys are kept, e.g. "Windows Credential Manager". */
  store: string
  providers: ByokProviderStatus[]
  /**
   * One of the user's own models can run, so Fabricator works without a Copilot
   * sign-in (as `CopilotAuthStatus.ownModels` reports it).
   */
  ownModels: boolean
}

/** Opt-in experimental feature flags (Settings → Experiments). */
export interface ExperimentFlags {
  /**
   * Team workspaces: share apps through a private GitHub repository, work on
   * branches, and publish through a pipeline that deploys with a service
   * principal. Team apps never deploy from this computer. Turning it off hides
   * team workspaces without deleting anything.
   */
  teamWorkspaces?: boolean
  /**
   * Work IQ: chat offers the Work IQ plugin, which looks up your Microsoft 365
   * email, meetings, files, Teams messages and people, read-only, through
   * Microsoft's Work IQ MCP server. Each chat still has it off until it's
   * turned on there.
   */
  workIq?: boolean
  /**
   * Collect training data: each Build chat turn is recorded as it finishes,
   * with your rating of it, so it can be exported as a dataset that
   * fine-tunes a smaller model. Recordings stay on this computer until you
   * export them; turning it off stops recording and keeps what's recorded.
   */
  trainingData?: boolean
  /**
   * Ask your apps: Fabricator keeps an index of the projects on this computer,
   * and a full-screen Ask finds the apps that can answer a question and reads
   * their data as you. It changes an app's data, or runs its functions, only
   * after you approve each call. Turning it off hides Ask and keeps the index.
   */
  askApps?: boolean
  /**
   * GitHub and Azure DevOps steps in publish pipelines: waiting for a pull
   * request, and following or running a workflow. The pipelines themselves are
   * always there.
   */
  publishPipelines?: boolean
  /**
   * Kaizen: Copilot reads how people use a published app and where it fails,
   * from its telemetry, and suggests what to do next, when asked or on a
   * schedule. Turning it off stops its runs and keeps what it suggested.
   */
  kaizen?: boolean
}

/**
 * A chat plugin: an MCP server chat can use. Fabric IQ reads the Power BI
 * reports and semantic models you can open; Work IQ (an experiment) reads your
 * Microsoft 365 data; `mcp:<id>` is an MCP server you added. Supporting items
 * (an experiment) aren't a server: they give chat the tools that create and
 * change the Fabric items the app relies on, with your approval.
 */
export type ChatPluginId = 'fabric-iq' | 'work-iq' | 'supporting-items' | `mcp:${string}`

/**
 * How Fabricator reaches an MCP server: a command it runs on this computer
 * (`stdio`), or a remote server's URL, over streamable HTTP (`http`) or the
 * older Server-Sent Events (`sse`).
 */
export type McpTransport = 'stdio' | 'http' | 'sse'

/**
 * An MCP server you added. Only the names of its environment variables or
 * headers are here: their values stay in the OS credential store, and never
 * come back to the renderer.
 */
export interface McpServer {
  /** Stable id: starts its tools' names (`chart-generate_bar_chart`); its plugin id is `mcp:<id>`. */
  id: string
  name: string
  transport: McpTransport
  /** The program a command server runs (`npx`), and its arguments. */
  command?: string
  args?: string[]
  /** A remote server's URL. */
  url?: string
  /** Names of the environment variables a command server gets. */
  env?: string[]
  /** Names of the headers a remote server gets. */
  headers?: string[]
  /** Chat may call only the tools the server marks as read-only. */
  readOnly: boolean
  /** When it was added (ISO 8601). */
  addedAt: string
  /**
   * Environment variables that get the API key you saved for one of your
   * model providers, by name: the provider's id. Each is in `env` too.
   */
  providerKeys?: Record<string, string>
  /** A tool you made with Copilot: Fabricator runs its code with Node.js. */
  made?: MadeTool
}

/** What Fabricator keeps about a tool you made with Copilot, beside its code. */
export interface MadeTool {
  /** What it does, in one line Copilot wrote. */
  summary: string
  /** What you asked for when it was made, then each change, oldest first. */
  requests?: string[]
  /** When its code last changed (ISO 8601). */
  updatedAt: string
  /** Its summary before the last change, while that change can be undone. */
  previousSummary?: string
}

/** An environment variable or header of a server being saved. */
export interface McpValueInput {
  name: string
  /** Its new value; leave it out to keep the saved one. */
  value?: string
  /** An environment variable only: it gets the key you saved for this model provider. */
  provider?: string
}

/**
 * A server to add, or the new version of one (with its `id`). Names left out
 * of `env` or `headers` are removed with their values.
 */
export interface McpServerInput {
  id?: string
  name: string
  transport: McpTransport
  command?: string
  args?: string[]
  url?: string
  env?: McpValueInput[]
  headers?: McpValueInput[]
  readOnly?: boolean
}

/** One tool an MCP server offers. */
export interface McpToolInfo {
  name: string
  description?: string
}

/** What checking an MCP server found. */
export interface McpCheckResult {
  status: 'connected' | 'needs-sign-in' | 'failed'
  /** Why it didn't connect, in words you can act on. */
  error?: string
  /** The tools it offers, once connected. */
  tools?: McpToolInfo[]
}

/**
 * A tool to make with Copilot. A key without a value yet is one the tool
 * reads, which you add once it's made.
 */
export interface ToolMakeInput {
  /** Its name; empty lets Copilot name it. */
  name: string
  /** What the tool should do, in your words. */
  request: string
  /** The environment variables (keys) it gets. */
  env?: McpValueInput[]
  readOnly?: boolean
}

/** What Copilot is doing while it makes or changes a tool. */
export type ToolMakerEvent =
  /** Copilot started working, on this model when it's known. */
  | { kind: 'started'; model?: string }
  /** What Copilot says as it works: the end of what it's writing now. */
  | { kind: 'saying'; text: string }
  | { kind: 'reading'; url: string }
  /** The tool's code as Copilot writes it, so far; then as it saved it. */
  | { kind: 'writing'; code: string }
  | { kind: 'checking' }
  | { kind: 'works'; tools: string[] }
  | { kind: 'failed'; error: string }
  | { kind: 'retrying' }

/** A tool Copilot made or changed. */
export interface ToolMadeResult {
  /** Every MCP server, with the tool. */
  servers: McpServer[]
  id: string
  tools: McpToolInfo[]
  /** What Copilot says about it. */
  message: string
  /** Environment variables its code reads that it doesn't get yet. */
  missingKeys?: string[]
}

/** One tool of a tool you made, with what it takes. */
export interface MadeToolSpec {
  name: string
  description: string
  /** Its arguments: a JSON Schema of type "object". */
  inputSchema: JsonSchema
  readOnly: boolean
}

/** The parts of a JSON Schema a try's form reads. */
export interface JsonSchema {
  type?: string | string[]
  title?: string
  description?: string
  properties?: Record<string, JsonSchema>
  required?: string[]
  enum?: unknown[]
  default?: unknown
  items?: JsonSchema
}

/** Something a tool returned when you tried it. */
export type ToolTryContent = { type: 'text'; text: string } | { type: 'image'; url: string }

/** A file a try saved or changed. */
export interface ToolTryFile {
  /** Its path in the try's folder, with `/`. */
  path: string
  size: number
  /** A small picture's `data:` URL. */
  image?: string
}

/** What trying one of a tool's tools did. */
export interface ToolTryResult {
  isError: boolean
  content: ToolTryContent[]
  files: ToolTryFile[]
  /** The folder it ran in, standing in for an app's. */
  folder: string
  ms: number
}

/** A tool's code. */
export interface ToolCode {
  code: string
  path: string
  /** Its code before the last change, while that change can be undone. */
  previous?: string
}

/** An environment variable a shared tool needs: a model provider's key, or a value of its own. */
export interface SharedToolKey {
  name: string
  provider?: string
}

/** A shared tool, read from its file, to review before it's added. */
export interface ToolImportPreview {
  path: string
  /** The file as reviewed: adding refuses a file that changed since. */
  digest: string
  /** Its name, unique among your servers. */
  name: string
  summary: string
  requests: string[]
  keys: SharedToolKey[]
  readOnly: boolean
  code: string
}

/** A shared tool to add, as you reviewed it. */
export interface ToolImportInput {
  path: string
  /** The preview's digest of the file. */
  digest: string
  name: string
  env?: McpValueInput[]
  readOnly?: boolean
}

/** How you rated a recorded chat turn as a training example. */
export type TrainingRating = 'good' | 'bad'

/** What the Collect training data experiment has recorded (Settings → Training data). */
export interface TrainingSummary {
  /** Turns that can become examples. */
  turns: number
  /** Earlier turns kept only as the history later turns saw. */
  contextTurns: number
  /** Turns by the model that answered, most first (a turn on Auto counts for each model). */
  models: TrainingModelStats[]
  /** The recordings' size on disk, in bytes. */
  bytes: number
  /** The folder they're kept in. */
  folder: string
  /** When the last turn was recorded (ISO 8601). */
  lastRecordedAt?: string
}

/** One model's recorded turns. */
export interface TrainingModelStats {
  model: string
  turns: number
  /** Turns that finished, with no error, stop or time-out. */
  finished: number
  good: number
  bad: number
  /** Tokens its turns read and wrote, as their usage reported them. */
  tokens: number
  /** It runs on a server you run (Ollama, an OpenAI-compatible server). */
  local: boolean
}

/** The model a dataset is for. */
export interface TrainingStudent {
  id: string
  name: string
}

/** Earlier messages from the chat in each example: none, the requests and replies, or all of it. */
export type TrainingHistory = 'none' | 'brief' | 'full'

/** What to put in an exported dataset. */
export interface TrainingExportOptions {
  /** The folder the dataset's own folder goes in. */
  folder: string
  /** The models whose turns become examples. */
  teachers: string[]
  student?: TrainingStudent
  /** Only turns rated good; else every finished turn not rated bad. */
  onlyGood: boolean
  /** Include the teacher's reasoning summaries. */
  reasoning: boolean
  history: TrainingHistory
  /** Mask secrets, email addresses and your home folder. */
  mask: boolean
  skipWorkIq: boolean
  skipImages: boolean
  /** The share of chats held out for evaluation, in percent (at most 50). */
  evalPercent: number
  /** The longest example, in estimated tokens; 0 is no limit. */
  maxTokens: number
}

/** Why an export left turns out. */
export type TrainingSkipReason =
  | 'notTeacher'
  | 'notFinished'
  | 'ratedBad'
  | 'notRatedGood'
  | 'workIq'
  | 'images'
  | 'unreadable'
  | 'noTools'
  | 'studentTools'
  | 'empty'
  | 'tooLong'

export interface TrainingSkip {
  reason: TrainingSkipReason
  count: number
}

/** What an export wrote. */
export interface TrainingExportResult {
  /** The dataset's folder. */
  folder: string
  train: number
  eval: number
  /** Estimated tokens across the examples. */
  tokens: number
  skipped: TrainingSkip[]
  /** The student's tools were known, so examples calling others were left out. */
  studentToolsChecked: boolean
}

/** How exporting a dataset is going. */
export interface TrainingExportProgress {
  /** Recorded turns looked at so far, of `total`. */
  done: number
  total: number
}

/** How adding earlier chats is going. */
export interface TrainingBackfillProgress {
  /** Saved sessions looked at so far, of `total`. */
  scanned: number
  total: number
  /** Turns added so far. */
  turns: number
}

/** What adding earlier chats did. */
export interface TrainingBackfillResult {
  /** Chats that had turns to add. */
  chats: number
  /** Turns added. */
  turns: number
  /** Turns that were already recorded. */
  known: number
  cancelled: boolean
}

export interface CreateProjectInput {
  name: string
  /**
   * Template the project is scaffolded from: a template built into the Rayfin
   * CLI ('universal-app', the CLI's default, also used when empty) or a community
   * template URL (e.g. an awesome-rayfin git/tarball URL) — `npm create
   * @microsoft/rayfin -- -t` accepts either.
   */
  template: string
  /**
   * For a multi-template source URL, the specific template to pick
   * (`npm create @microsoft/rayfin -- --template-name <name>`). Ignored for
   * built-in templates.
   */
  templateName?: string
  /**
   * The folder the project goes in, when it isn't the projects folder. It must
   * exist: New project offers to create it.
   */
  location?: string
  /**
   * The line of Rayfin releases it starts on, such as `'1.36'`: one of
   * `projects.rayfinLines()`. The first of those when absent. When the npm
   * registry lists none of its releases, it starts on the newest line it lists.
   */
  rayfinLine?: string
}

export interface ProjectActionResult {
  ok: boolean
  error?: string
  project?: StudioProject
}

/** What exporting a project would put in its `.fabricator` file (`projects.exportPreview`). */
export interface ExportPreview {
  /** The app's files: how many, and their total size in bytes. */
  files: number
  bytes: number
  /** Its version history, when the project has its own git repository. */
  history?: { versions: number; bytes: number }
  /** Where it's published, when it is. */
  deployment?: ExportDeployment
  /** Secrets the app declares. Their values never go in an export. */
  secrets: string[]
  /** Files git would keep that stay out because they may hold secrets. */
  keptOut: string[]
  /** What exporting it as an app (`.rayfin`) would say about it. */
  app: ExportApp
}

/** The app an app export (`.rayfin`) installs, for the export dialog. */
export interface ExportApp {
  name: string
  /** Its `rayfin.yml` version. */
  version?: string
  /**
   * The icon its page names, as a `data:` URL, for the dialog to draw at each
   * size. Absent when it has none: the dialog draws one.
   */
  icon?: string
}

/** The app's icon at one size, as the export dialog drew it. */
export interface AppIconImage {
  /** Its width and height in pixels. */
  size: number
  /** A PNG, as base64. */
  png: string
}

/** The published app an export can point the recipient's publishes at. */
export interface ExportDeployment {
  /** The workspace, by the name Rayfin records it under. */
  workspace: string
  workspaceId?: string
  /** The published app's address. */
  url?: string
  /** The app in the Fabric portal. */
  portalUrl?: string
}

/** What goes in an export besides the app's code. */
export interface ExportOptions {
  history: boolean
  deployment: boolean
}

export interface ExportResult {
  ok: boolean
  /** Nothing was saved: the save dialog was closed, or the export was stopped. */
  cancelled?: boolean
  /** Where the file was saved. */
  path?: string
  /** Its size in bytes. */
  bytes?: number
  /** Files in it. */
  files?: number
  error?: string
}

/** Progress while a project is exported (`id` is the project) or imported (`id` is `import`). */
export interface ZipProgressEvent {
  id: string
  phase: 'packing' | 'unpacking'
  processed: number
  total: number
}

/** What importing a file would bring in, read without unpacking it (`projects.inspectImport`). */
export interface ImportPreview {
  name: string
  /** Who exported it, as the export records it. */
  from?: string
  /** When it was exported (ISO 8601). */
  exportedAt?: string
  /** The app's files: how many, and their total size in bytes. */
  files: number
  bytes: number
  /** It comes with its version history. */
  history: boolean
  /** The workspace its publishes go to, when it says where it's published. */
  workspace?: string
  /** Secrets the app declares, which need values on this computer. */
  secrets: string[]
  /** The new folder it would be unpacked into. */
  folder: string
}

export interface ImportResult {
  ok: boolean
  error?: string
  project?: StudioProject
}

/** An app installed from a `.rayfin` file (`apps.list`). */
export interface InstalledApp {
  /** Who the app is: a file with the same key updates it. */
  key: string
  name: string
  version?: string
  /** Who exported it. */
  from?: string
  /** When the file it came from was exported (ISO 8601). */
  exportedAt?: string
  installedAt: string
  updatedAt: string
  /** Its icon, as a `data:` URL. */
  icon?: string
  /** Its window is open. */
  open: boolean
}

/** An app file (`.rayfin`), read before it's installed. */
export interface AppFilePreview {
  path: string
  key: string
  name: string
  version?: string
  from?: string
  exportedAt?: string
  /** The app's files: how many, and their total size in bytes. */
  files: number
  bytes: number
  /** Secrets the app declares, which have no values on this computer. */
  secrets: string[]
  icon?: string
}

/** What an app's window is for, for the page Fabricator shows in it (`apps.window`). */
export interface AppWindowInfo {
  /** The app's key; empty when the window only says why a file can't be opened. */
  key: string
  /**
   * `install`: a file to install, after asking. `update`: a file of an
   * installed app that isn't what's installed. `run`: the installed app.
   * `error`: nothing to run (`error` says why).
   */
  mode: 'install' | 'update' | 'run' | 'error'
  file?: AppFilePreview
  installed?: InstalledApp
  error?: string
  /** Its local backend. */
  status: LocalStatus
}

/** Installing an app, as it goes (`apps.onProgress`). */
export interface AppProgressEvent {
  key: string
  /** `unpacking` (`processed` of `total` files) or `packages` (npm's `line`s). */
  phase: 'unpacking' | 'packages'
  processed: number
  total: number
  line?: string
}

/** How installing, starting or removing an app went. */
export interface AppActionResult {
  ok: boolean
  /** `not-installed`, `busy`, `install-failed`, `node-missing`, `no-port` or `remove-failed`. */
  code?: string
  error?: string
}

/* ------------------------------------------------------------------ *
 * Security check of a project or app file, before it's imported or installed
 * ------------------------------------------------------------------ */

/**
 * What a security check covers. `install`: what npm runs on install.
 * `packages`: where its packages come from. `network`: what it sends where.
 * `hidden`: obfuscated code and text aimed at AI tools. `system`: what reaches
 * outside the app. `agents`: instructions for coding agents (projects only).
 */
export type SecurityAreaId = 'install' | 'packages' | 'network' | 'hidden' | 'system' | 'agents'
export type SecuritySeverity = 'high' | 'medium' | 'low' | 'note'
/** `clear`: nothing risky. `caution`: worth a look first. `danger`: could do harm. */
export type SecurityVerdict = 'clear' | 'caution' | 'danger'

/** One risk a security check found. */
export interface SecurityFinding {
  /** `check:<rule>` for Fabricator's own checks, `ai:<hash>` for Copilot's. */
  id: string
  area: SecurityAreaId
  severity: SecuritySeverity
  /** `fabricator`: found by reading the files. `copilot`: Copilot's review, its evidence checked against the file. */
  source: 'fabricator' | 'copilot'
  title: string
  /** Plain text; `code` is in backticks. */
  detail: string
  /** What to do about it. */
  advice?: string
  /** What Copilot made of one of Fabricator's findings, having read the code it points at. */
  assessment?: string
  /** Path in the package. */
  file?: string
  line?: number
  endLine?: number
  /** The lines around it, secret-looking values masked, from `excerptStart`. */
  excerpt?: string
  excerptStart?: number
  /** More places it occurs: `path` or `path:line`. */
  places?: string[]
}

export interface SecurityAreaResult {
  area: SecurityAreaId
  status: 'clear' | 'flagged' | 'skipped'
  note?: string
}

/** What a security check found (`security.check`). */
export interface SecurityReport {
  /** Copilot's review finished. Fabricator's own checks ran either way. */
  ok: boolean
  /** Set by the worst finding, and made stricter, never looser, by Copilot's own verdict. */
  verdict: SecurityVerdict
  summary: string
  findings: SecurityFinding[]
  areas: SecurityAreaResult[]
  /** Files in the package, and those Copilot could read. */
  files: number
  readable: number
  durationMs: number
  /** Why Copilot's review didn't finish. */
  error?: string
  /** Copilot stopped before it covered every area. */
  partial?: boolean
  /** The user stopped the check. */
  cancelled?: boolean
}

/** A security check as it goes (`security.onEvent`). */
export type SecurityEvent =
  /** Unpacked for the review: where (steps name files in it), how many files, and the areas covered. */
  | { type: 'started'; root: string; files: number; areas: SecurityAreaId[] }
  /** A tool call Copilot made (sent on start and again when it finishes). */
  | { type: 'activity'; tool: ChatToolCall }
  /** A finding, new or updated (the same `id`). */
  | { type: 'finding'; finding: SecurityFinding }
  | { type: 'areas'; results: SecurityAreaResult[] }
  | { type: 'summary'; text: string }

export interface SecurityEventEnvelope {
  checkId: string
  event: SecurityEvent
}

/**
 * `window.api.security`: check a `.fabricator`, `.rayfin` or project `.zip`
 * file for security risks before it's imported or installed. Fabricator's own
 * checks read the files; Copilot, on Auto, reviews the code without running
 * any of it, in a session that can only read the unpacked file.
 */
export interface SecurityCheckApi {
  /**
   * Check the file at `path`, streaming events under `checkId`. Resolves with
   * the report however the check ends (stopped, or Copilot unavailable, too);
   * rejects only when the file can't be checked at all.
   */
  check: (checkId: string, path: string) => Promise<SecurityReport>
  /** Stop a check. Resolves with whether one was running. */
  cancel: (checkId: string) => Promise<boolean>
  onEvent: (cb: (envelope: SecurityEventEnvelope) => void) => () => void
}

/** Whether a new project's name is free where it will be saved. */
export interface ProjectNameCheck {
  ok: boolean
  /** Why the name can't be used, in plain language. */
  message?: string
}

/** Whether a folder a new project could go in can take it. */
export interface ProjectLocationCheck {
  ok: boolean
  /** The folder doesn't exist yet, so it can be created. */
  missing?: boolean
  /** Why it can't take the project, in plain language. */
  message?: string
}

/**
 * Whether deploying the active project into a workspace would replace another
 * app: `rayfin up -y` reuses a same-named Rayfin app there on a first deploy.
 */
export interface DeployTargetCheck {
  /** The Fabric item name the project deploys as (`rayfin.yml` `id`). */
  itemName?: string
  /** The existing app's name, when one would be replaced. */
  conflict?: string
  /** The check couldn't run; the deploy isn't blocked. */
  error?: string
  /**
   * The workspace's Rayfin apps the project can publish into instead of a new
   * app: none when it already publishes there, or its Rayfin CLI is before 1.36.
   */
  apps?: string[]
}

/** What deleting one of a project's published apps did. */
export interface DeployRemoveResult {
  ok: boolean
  /** Fabric needs you to sign in again before it deletes the app. */
  needsLogin?: boolean
  error?: string
}

/** A compact snapshot of a project's git working tree. */
export interface GitStatus {
  /** False when the folder is missing or is not a git repository. */
  isRepo: boolean
  /** Current branch name (or a detached-HEAD label) when known. */
  branch?: string
  /** Files with staged, unstaged, or untracked changes. */
  changedCount: number
  /** True when the repo has no commits yet (unborn HEAD). */
  noCommits?: boolean
  /** A merge is waiting to be finished. */
  merging?: boolean
  /**
   * Files that still have conflicts, relative to the project folder: ones the
   * merge left unmerged, and, during a merge, ones with conflict markers left.
   */
  conflicts?: string[]
}

/** A branch the app can switch to. */
export interface GitBranch {
  /** A local branch's name, or a remote branch's, such as `origin/feature`. */
  name: string
  /** The remote branch a local branch follows, such as `origin/main`. */
  upstream?: string
  /** Only on the remote: switching to it makes a local branch that follows it. */
  remote?: boolean
}

export interface GitBranches {
  current?: string
  /** The local branches, then remote ones without a local branch, each most recently changed first. */
  branches: GitBranch[]
}

export interface GitCommitResult {
  ok: boolean
  error?: string
  /** The working-tree status after the commit attempt. */
  status: GitStatus
}

/** A commit message Copilot (on its Auto model) wrote for the uncommitted changes. */
export interface GitMessageResult {
  ok: boolean
  message?: string
  error?: string
}

/** Sentinel ref for "uncommitted working-tree changes" (vs a commit SHA). */
export const GIT_WORKING_REF = 'WORKING'

/** How one file changed in a commit or the working tree. */
export type GitChangeStatus = 'added' | 'modified' | 'deleted' | 'renamed'

/** One commit in a project's history — a friendly "what happened" timeline row. */
export interface GitCommitSummary {
  /** Full 40-char SHA — used as the ref for follow-up change/diff queries. */
  hash: string
  /** Abbreviated SHA for display. */
  shortHash: string
  /** First line of the commit message. */
  subject: string
  /** Author name. */
  author: string
  /** Human relative time, e.g. "2 hours ago". */
  relativeDate: string
  /** ISO timestamp (for tooltips). */
  isoDate: string
  /** Number of files this commit touched. */
  filesChanged: number
  /** Lines added across the commit. */
  insertions: number
  /** Lines removed across the commit. */
  deletions: number
}

/** A project's commit timeline plus a count of not-yet-committed changes. */
export interface GitHistory {
  /** False when the folder is missing or is not a git repository. */
  isRepo: boolean
  /** True when the repo has no commits yet. */
  noCommits?: boolean
  /** Most-recent-first commits (capped). */
  commits: GitCommitSummary[]
  /** Number of files with uncommitted (working-tree) changes. */
  workingChanges: number
  /** Current HEAD commit sha (used to flag the deployed commit). */
  head?: string
  /**
   * True when the code at HEAD differs from the deployed commit in anything that
   * ships with the app (agent guidance such as skills is ignored). Absent without
   * a deployment to compare, and for team apps, whose pipeline controls follow it.
   */
  liveDiffers?: boolean
}

/** Outcome of restoring a project to a past commit (never throws across IPC). */
export interface RevertResult {
  ok: boolean
  /** The new HEAD sha created by the restore (a fresh commit on top). */
  head?: string
  /** True when the project was already at that version (nothing to restore). */
  noChanges?: boolean
  /** It changed the app's packages (a `package.json` or npm lockfile), so they need installing again. */
  packagesChanged?: boolean
  error?: string
}

/** The chat turn to undo or bring back (`projects.git.undoTurn`), as its message has it. */
export interface TurnFiles {
  before: string
  after: string
  undone?: string
}

/** A chat turn undone, or brought back (`projects.git.undoTurn`). */
export interface UndoneTurn {
  ok: boolean
  /** The app changed since the turn, so undoing it would undo that too: nothing was done. */
  changedSince?: boolean
  /** The version that has what the turn changed. */
  after?: string
  /** The version that undid it, while it's undone. */
  undone?: string
  /** The app's packages changed, so they need installing again. */
  packagesChanged?: boolean
  error?: string
}

/** An app at one moment, as commits in its git history. */
export interface AppSnapshot {
  /** The version it was at. */
  version: string
  /** Its files: `version` or, with changes that weren't saved, a commit that has
   *  them and isn't in the history. */
  files: string
}

/** A chat turn's changes, saved as a version (`projects.git.saveTurn`). */
export interface SavedTurn {
  /** The new version's commit; absent when nothing was saved. */
  commit?: string
  /** The new version has what the turn changed and nothing else, so the turn can be undone. */
  undoable?: boolean
  /** Why the changes couldn't be saved: they stay as uncommitted changes. */
  error?: string
}

/**
 * Sync state of the current branch against its remote-tracking branch.
 * `ahead` = local commits not yet pushed; `behind` = remote commits not yet pulled.
 */
export interface GitRemoteStatus {
  /** False when the folder is missing or is not a git repository. */
  isRepo: boolean
  /** True when the repository has at least one configured remote. */
  hasRemote: boolean
  /** True when the current branch has an upstream/tracking branch set. */
  hasUpstream: boolean
  /** Current branch name when known. */
  branch?: string
  /** Local commits not on the upstream (pushable). */
  ahead: number
  /** Upstream commits not in the local branch (pullable). */
  behind: number
  /** Present when a `git fetch` was attempted but failed (offline/auth). */
  fetchError?: string
}

/** Outcome of a pull, push, merge or branch switch, carrying refreshed working-tree + remote status. */
export interface GitSyncResult {
  ok: boolean
  error?: string
  /** True when a pull couldn't be combined automatically (rebase conflict), or a merge stopped at conflicts. */
  conflict?: boolean
  /** It changed the app's packages (a `package.json` or npm lockfile), so they need installing again. */
  packagesChanged?: boolean
  status: GitStatus
  remote: GitRemoteStatus
}

/** One file changed within a commit or the working tree. */
export interface GitChange {
  /** Current project-relative path (the new path for renames). */
  path: string
  /** Previous path when the file was renamed. */
  oldPath?: string
  status: GitChangeStatus
  /** Lines added (0 for binary). */
  insertions: number
  /** Lines removed (0 for binary). */
  deletions: number
  /** True when git treats the file as binary (no text diff shown). */
  binary?: boolean
}

/** Before/after content for one file, to drive a side-by-side diff view. */
export interface GitFileDiff {
  path: string
  oldPath?: string
  status: GitChangeStatus
  /** Content before the change (empty for additions). */
  before: string
  /** Content after the change (empty for deletions). */
  after: string
  /** True when the file is binary and not shown. */
  binary?: boolean
  /** True when either side exceeded the viewer size cap. */
  tooLarge?: boolean
  /** Populated when the diff could not be produced. */
  error?: string
}

/** A node in a project's file tree (directories carry `children`). */
export interface FileNode {
  name: string
  /** Project-relative POSIX-style path. */
  path: string
  type: 'file' | 'dir'
  children?: FileNode[]
  /** True when git ignores this path (or it sits under an ignored folder). */
  ignored?: boolean
}

/** One folder's entries, for an `@` reference in chat to something outside the project. */
export interface DirListing {
  /** The folder, as an absolute path. */
  dir: string
  /** Folders first, then files, each by name. */
  entries: Array<{ name: string; dir: boolean }>
  /** The folder has more entries than were listed. */
  truncated?: boolean
  error?: string
}

/** A file or folder dropped on the chat composer, or picked on this computer, to reference. */
export interface ChatPathInfo {
  /** As dropped or picked: an absolute path. */
  path: string
  dir: boolean
}

/** Files and folders dragged onto Fabricator's window from the OS ({@link RayfinStudioApi.onFileDrop}). */
export interface FileDropEvent {
  /** `enter` and `over` as the drag moves over the window, `drop` when it's let go there, `leave` when it leaves or is cancelled. */
  type: 'enter' | 'over' | 'drop' | 'leave'
  /** What's dragged, as absolute paths: with `enter` and `drop`, else empty. */
  paths: string[]
  /** Where the pointer is, in the page's coordinates (`clientX`/`clientY`); `null` with `leave`. */
  point: { x: number; y: number } | null
}

/** The result of reading one project file for the viewer. */
export interface FileContent {
  path: string
  /** Size in bytes. */
  size: number
  /** UTF-8 text content (omitted for binary / too-large / errored reads). */
  content?: string
  /** True when the file is binary and not shown. */
  binary?: boolean
  /** True when the file exceeds the viewer size cap (larger for images). */
  tooLarge?: boolean
  /** Populated when the read failed. */
  error?: string
  /** True when the file doesn't exist (any longer), such as one deleted since it was opened. */
  missing?: boolean
  /** An image, as a `data:` URL, for the viewer to show (an SVG has its text too). */
  image?: string
}

/* ------------------------------------------------------------------ *
 * Chat (Copilot CLI)
 * ------------------------------------------------------------------ */

export type ChatToolState = 'running' | 'success' | 'error'

export interface ChatToolCall {
  /** Copilot toolCallId. */
  id: string
  /** Tool name, e.g. 'powershell', 'create', 'edit', 'view'. */
  name: string
  /** Human-friendly one-line summary (description / command / path). */
  title: string
  state: ChatToolState
  /** Captured tool output once complete (may be truncated for display). While a
   *  shell tool runs this accumulates its live output. */
  output?: string
  /** Full command line for shell tools (`title` carries the description). */
  command?: string
  /** Files the call reads or writes, as reported by the tool (usually absolute). */
  paths?: string[]
  /** Unified diff for file-mutating tools (edit/create/apply_patch). */
  diff?: string
  /** True when `diff` was capped for size. */
  diffTruncated?: boolean
  /** Lines added/removed, counted from the full diff before capping. */
  added?: number
  removed?: number
  /** Exit code reported by a shell tool. */
  exitCode?: number
  /** Epoch ms the renderer saw the call start / finish. */
  startedAt?: number
  endedAt?: number
  /**
   * The name the user gave the MCP server whose tool this is, for a server
   * they added; `title` then names the tool.
   */
  server?: string
  /**
   * For a step a subagent took: the id of the main agent's step that started
   * that agent (or the agent above it). The step shows under that one.
   */
  parent?: string
  /**
   * For a step that started a subagent: the agent, and how its run went. A
   * background agent keeps working after the step that started it finished.
   */
  agent?: ChatAgentRun
}

/** A subagent that a chat step started: its name, and how its run went. */
export interface ChatAgentRun {
  name: string
  state: ChatToolState
  /**
   * It runs in the background, so the step that started it only reports that
   * it started; its result goes to the main agent.
   */
  background?: boolean
}

/**
 * One chronological slice of an assistant turn, used to interleave the model's
 * prose with the tool calls it makes (instead of grouping all tools, then all
 * text). A `'tool'` segment references a {@link ChatToolCall} in `tools` by id so
 * tool-state updates stay in one place; a `'question'` segment likewise
 * references a {@link ChatPlanQuestion} in `questions` by id, which docks the
 * question card at the point in the feed where it was asked instead of letting
 * it drift to the bottom as the turn keeps streaming. A `'reasoning'` segment
 * holds the model's readable thinking for one step. Persisted so reloaded turns
 * keep order — every kind must also exist in the Rust `ChatSegment` DTO.
 */
export type ChatSegment =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; id: string }
  | { kind: 'question'; id: string }
  /** A supporting items review card, in `supportingReviews` by id, docked where it was raised. */
  | { kind: 'supporting'; id: string }
  | { kind: 'interjection'; text: string; thumbs?: string[] }
  | { kind: 'reasoning'; id?: string; text: string; startedAt?: number; elapsedMs?: number }

/** What Copilot Fusion chose for an assistant turn, shown under it. */
export interface ChatFusion {
  /** Auto's tier the turn ran at, as Copilot names its Fusion model ("hydrafusion-max"). */
  level: string
  /**
   * How Fusion ran each request in the turn, in order without repeats: "single",
   * "cascade" or "critique", or "fallback" when it couldn't plan one.
   */
  patterns: string[]
  /** The models that worked on the turn, in the order they started. */
  models: ChatFusionModel[]
  /** Copilot's description of how it ran the latest request. */
  hint?: string
}

/** A model in a Copilot Fusion turn and the phases it ran ("draft", "critic"…). */
export interface ChatFusionModel {
  id: string
  phases: string[]
}

/**
 * Streamed chat events sent from main -> renderer during a turn. The renderer
 * appends 'delta' text to the active assistant bubble and tracks tool calls by id.
 */
export type ChatEvent =
  | { type: 'delta'; text: string }
  | { type: 'reasoning'; id: string; text: string }
  | { type: 'tool-start'; tool: ChatToolCall }
  | { type: 'tool-output'; id: string; text: string }
  /** A subagent started by step `id` began, got its name, or finished. */
  | { type: 'agent'; id: string; name: string; state: ChatToolState; background?: boolean }
  | {
      type: 'tool-end'
      id: string
      state: ChatToolState
      output?: string
      diff?: string
      diffTruncated?: boolean
      added?: number
      removed?: number
      exitCode?: number
    }
  | { type: 'notice'; text: string }
  /** Chat turned a plugin on in the project (Fabric IQ, when the user agreed), so its plugins changed. */
  | { type: 'plugins-changed' }
  | { type: 'fusion'; fusion: ChatFusion }
  | { type: 'error'; text: string }
  | { type: 'result'; ok: boolean; filesModified: string[]; ranDeploy: boolean }
  | {
      type: 'plan-proposed'
      requestId: string
      summary: string
      planContent: string
      /** Allowed continuations, e.g. 'interactive' | 'autopilot' | 'autopilot_fleet' | 'exit_only'. */
      actions: string[]
      recommendedAction: string
    }
  | { type: 'plan-resolved'; requestId: string }
  | { type: 'plan-content'; content: string; operation: string }
  | { type: 'plan-todos'; todos: ChatPlanTodo[]; dependencies: ChatPlanDependency[] }
  | { type: 'mode-changed'; mode: ChatMode }
  | {
      type: 'plan-question'
      requestId: string
      question: string
      choices?: string[]
      allowFreeform: boolean
    }
  | { type: 'plan-question-resolved'; requestId: string; answer?: string }
  | {
      type: 'agent-question'
      requestId: string
      question: string
      choices?: string[]
      allowFreeform: boolean
    }
  /** A supporting items review card, whole; each change sends it again (keep the latest by `review.id`). */
  | { type: 'supporting-review'; review: SupportingReview }

/** Envelope so the renderer can route events to the right project's conversation. */
export interface ChatEventEnvelope {
  projectId: string
  /** Correlates events to a single send() turn. */
  turnId: string
  event: ChatEvent
}

export interface ChatTurnResult {
  ok: boolean
  error?: string
  filesModified: string[]
  /** True when the agent ran a full `rayfin up` during the turn. */
  ranDeploy: boolean
  /**
   * Chat continues in a new message, which the app sends: `supporting-items`
   * once the user turned supporting items on during the turn, so the new
   * message's session has their tools.
   */
  continueWith?: 'supporting-items'
}

/** Result of a `chat.steer` call. */
export interface SteerResult {
  /**
   * True when a turn was in flight and the message was handled (interjected, or
   * routed as plan-revision feedback). False when nothing was running — the
   * renderer then sends the message as a normal new turn.
   */
  steered: boolean
}

/** How the signed-in account pays for Copilot's models. */
export type CopilotBilling = 'ai_credits' | 'premium_requests'

/** One model's share of a chat's usage. */
export interface ChatModelUsage {
  /** The model's id, as the session called it. */
  model: string
  /** Its name when it was called. */
  name: string
  /** Ran on your own API key: its provider bills it, so only tokens are known. */
  ownKey: boolean
  /** For a model on your own key, the provider that bills it ("Anthropic"). */
  provider?: string
  /** Input tokens, including those read from the prompt cache. */
  inputTokens: number
  /** Input tokens read from the prompt cache. */
  cachedTokens: number
  outputTokens: number
  aiCredits: number
  premiumRequests: number
}

/** What a project's Build chat has used, from its Copilot session. */
export interface ChatUsage {
  /** The Copilot session the totals are for. */
  sessionId: string
  billing: CopilotBilling
  /** AI credits Copilot's models used (one credit is US$0.01). */
  aiCredits: number
  /** Some of Copilot's calls reported no credits, so `aiCredits` is a floor. */
  creditsPartial: boolean
  /** Premium requests Copilot's models used. */
  premiumRequests: number
  /** Each model's share, Copilot's first. */
  models: ChatModelUsage[]
}

/** The signed-in account's Copilot allowance (its premium interactions quota). */
export interface CopilotQuota {
  /** What the allowance counts. */
  unit: CopilotBilling
  unlimited: boolean
  /** The allowance for the current period. */
  entitlement: number
  /** How much of it is used. */
  used: number
  remainingPercent: number
  /** Usage past the allowance. */
  overage: number
  /** Usage may go on past the allowance, billed as additional usage. */
  overageAllowed: boolean
  /** When the allowance resets (ISO 8601). */
  resetDate?: string
}

/* ------------------------------------------------------------------ *
 * Rayfin CLI / SDK versions
 * ------------------------------------------------------------------ */

/** Installed vs. latest version for one of a project's @microsoft/rayfin-* packages. */
export interface RayfinPackageVersion {
  /** npm package name, e.g. '@microsoft/rayfin-cli'. */
  name: string
  /** 'cli' for @microsoft/rayfin-cli, otherwise 'sdk' (the runtime libraries). */
  kind: 'cli' | 'sdk'
  /** Version resolved in the project's node_modules, or null when not installed. */
  installed: string | null
  /** Latest stable version on npm (null when offline / the lookup failed). */
  latest: string | null
  /** True when {@link latest} is a newer stable release than {@link installed}. */
  upgradable: boolean
}

/**
 * The project's local Rayfin toolchain version — the CLI plus the SDK libraries
 * pinned in its package.json — and whether a newer release is available. Drives
 * the status-bar version chip and the "update with Copilot" hand-off.
 */
export interface RayfinVersionInfo {
  /** Headline installed version (the CLI, falling back to the SDK), or null. */
  version: string | null
  /** Newest stable version available across the project's Rayfin packages. */
  latest: string | null
  /** True when at least one Rayfin package can be upgraded. */
  upgradeAvailable: boolean
  /** Per-package detail, used to build the upgrade prompt + popover. */
  packages: RayfinPackageVersion[]
  /**
   * Where Fabricator's updates go, for the headline package (Rayfin's packages
   * ship in lockstep): the newest stable release the bundled local backend
   * runs (`rayfin-local.json` `sdk.supported`) that isn't newer than npm's
   * `latest`, so the app keeps running on this computer. Absent when npm
   * couldn't list the releases or none is.
   */
  recommended?: string
  /** A stable release newer than {@link recommended}, which Fabricator offers too, with a warning. */
  newer?: RayfinNewerRelease
}

/**
 * A Rayfin release newer than the one Fabricator's updates go to: the newest
 * on npm, whatever its dist-tag, such as a `preview` 2.0.0 while `latest` is
 * 1.36.2.
 */
export interface RayfinNewerRelease {
  version: string
  /** Whether it's npm's `latest`. One that isn't might be unstable. */
  isLatest: boolean
  /** Whether the bundled local backend runs it; with one it doesn't, some things might not work as expected here. */
  runsLocally: boolean
}

/** The newest Rayfin releases, for Home's update offers (`rayfin.latest`). */
export interface RayfinLatest {
  /** The newest stable release on npm: its `latest` dist-tag. */
  latest?: string
  /** Where every app's updates go, as {@link RayfinVersionInfo.recommended}. */
  recommended?: string
}

/* ------------------------------------------------------------------ *
 * Skills
 * ------------------------------------------------------------------ */

/**
 * A curated app-building "skill" the user can switch on per project. Active
 * skills are inlined into the project's `.github/copilot-instructions.md` so the
 * agent applies them. The base skill is always on and cannot be removed.
 */
export interface SkillInfo {
  /** Stable id, e.g. 'buttery-animations'. */
  id: string
  /** Short human title shown on the card. */
  title: string
  /** One-line description of what the skill does. */
  description: string
  /** Emoji/glyph for the card. */
  icon: string
  /** True for the locked base skill (always active, can't be removed). */
  base: boolean
  /** Whether the skill is currently active for the project. */
  active: boolean
  /** Catalog grouping (e.g. 'Design & feel'); absent for base/custom skills. */
  category?: string
  /** True for an on-disk skill that isn't part of our curated catalog. */
  custom?: boolean
  /**
   * True when this custom skill comes from the global, reusable custom-skill
   * library (vs. a project-local, agent-authored skill). Library skills can be
   * edited or deleted from the library, and toggled into any project.
   */
  library?: boolean
  /**
   * True when the app has an older copy of this catalog skill than Fabricator
   * ships. Turning the skill on again writes the latest version.
   */
  outdated?: boolean
  /**
   * True when a skill that lives only in this app can be saved to the library
   * (its name is a plain slug no built-in or Rayfin skill uses).
   */
  promotable?: boolean
}

/** Result of toggling a skill: ok plus the refreshed skill list. */
export interface SkillActionResult {
  ok: boolean
  /** The project's full skill catalog with updated active flags. */
  skills: SkillInfo[]
  /** Set when ok is false. */
  error?: string
}

/** The raw SKILL.md behind a skill, for the read-only preview. */
export interface SkillSource {
  ok: boolean
  /** True when the content is the file on disk; false when it's a catalog sample. */
  installed: boolean
  /** The SKILL.md text (frontmatter + markdown body) when ok. */
  content?: string
  /** Set when ok is false. */
  error?: string
}

/**
 * One entry in the global, reusable custom-skill library (stored under the app
 * data dir). Presentation fields come from the library folder's `meta.json`.
 */
export interface CustomSkillInfo {
  /** Stable slug id, e.g. 'team-brand'. */
  id: string
  /** Human title shown on the card. */
  title: string
  /** Short one-line description for the card. */
  description: string
  /** Emoji/glyph for the card. */
  icon: string
  /** True when the library skill ships extra files under `references/`. */
  hasReferences: boolean
}

/** Payload to create or edit a library skill from the in-app authoring form. */
export interface CustomSkillSaveInput {
  /** Present when editing an existing library skill; omit to create a new one. */
  id?: string
  /** Human title (also slugified into the id on create). */
  title: string
  /** Short card description; falls back to the frontmatter description when empty. */
  description: string
  /** Emoji/glyph; defaults to a puzzle piece when empty. */
  icon?: string
  /** The full SKILL.md the user authored/edited (frontmatter + body). */
  content: string
}

/** Result of a library mutation (save/import/remove): ok plus the refreshed library. */
export interface CustomSkillActionResult {
  ok: boolean
  /** The id created or edited, when ok. */
  id?: string
  /** The refreshed custom-skill library. */
  library: CustomSkillInfo[]
  /** Set when ok is false and it was a real failure (absent on a cancelled dialog). */
  error?: string
}

/**
 * A read-only preview of a picked skill folder / `.md` / `.zip`, shown before the
 * user commits to adding it.
 */
export interface CustomSkillPreview {
  ok: boolean
  /** True when the user dismissed the picker (a no-op, not an error). */
  cancelled: boolean
  error?: string
  /** Absolute path of the picked folder/file, passed back to install on confirm. */
  sourcePath?: string
  /** The picked SKILL.md content. */
  content?: string
  title?: string
  description?: string
  icon?: string
  /** How many `references/*.md` files would come along. */
  referenceCount: number
}

/* ------------------------------------------------------------------ *
 * Function secrets
 * ------------------------------------------------------------------ */

/**
 * One function secret: its name and description from `rayfin/rayfin.yml`, and
 * whether the published app has a value. Values are write-only and never returned.
 */
export interface SecretInfo {
  name: string
  /** What it's for, as recorded in `rayfin.yml`. */
  description?: string
  /** Listed in `rayfin.yml`, so functions can reference it by name. */
  declared: boolean
  /** The published app has a value for it. */
  stored: boolean
  createdAt?: string
  updatedAt?: string
}

/**
 * Why the published app's secrets can't be managed here (`not-deployed`: the
 * app isn't published yet), or `ready`.
 */
export type SecretsStatus = 'ready' | 'not-deployed' | 'team' | 'update-rayfin' | 'error'

/**
 * A project's secrets on its published app (from the Rayfin CLI), or why they
 * can't be managed here. Their values on this computer are `local.secrets`'.
 */
export interface SecretsState {
  status: SecretsStatus
  /** With `ready`, every secret; otherwise only the ones `rayfin.yml` lists. */
  secrets: SecretInfo[]
  /** With `team`, each deployment's secrets (read-only): the published app, then your preview. */
  environments?: SecretEnvironment[]
  /** `services.functions.enabled` in `rayfin.yml`: only functions read secrets. */
  functionsEnabled: boolean
  /** The app's Rayfin CLI version, when it's installed. */
  rayfinVersion?: string
  error?: string
  /** The error looks like an expired Fabric sign-in. */
  signIn?: boolean
}

/** One deployment of a team app and its secrets. */
export interface SecretEnvironment {
  kind: 'published' | 'preview'
  /** There's a deployed app to hold secrets. */
  deployed: boolean
  secrets: SecretInfo[]
  /** The app in the Fabric portal, where its secrets can be changed. */
  portalUrl?: string
  /** Why the secrets couldn't be read. */
  error?: string
}

/** Result of setting or deleting a secret. */
export interface SecretActionResult {
  ok: boolean
  error?: string
  /** The error looks like an expired Fabric sign-in. */
  signIn?: boolean
}

/* ------------------------------------------------------------------ *
 * Advisor
 * ------------------------------------------------------------------ */

export type {
  AdvisorCategoryId,
  AdvisorCondition,
  AdvisorDismissReason,
  AdvisorDismissal,
  AdvisorFacts,
  AdvisorFinding,
  AdvisorFindingRecord,
  AdvisorFindingSet,
  AdvisorHandoff,
  AdvisorLoadResult,
  AdvisorLocation,
  AdvisorPackage,
  AdvisorProjectFile,
  AdvisorProjectSnapshot,
  AdvisorQuickRef,
  AdvisorReport,
  AdvisorResolved,
  AdvisorRuleDef,
  AdvisorRuleResult,
  AdvisorRuleStatus,
  AdvisorRunRequest,
  AdvisorSeverity,
  AdvisorSnapshot,
  AdvisorSource,
  AdvisorUiState,
  AdvisorVerdict,
  AdvisorVerdictStatus,
  ChatAdvisorFix,
  ChatAdvisorSummary
} from './advisor/types'

/** Streamed advisor events (main -> renderer). */
export type AdvisorEvent =
  /** A tool call the deep review made (sent on start and again when it finishes). */
  | { type: 'activity'; tool: ChatToolCall }
  /** A finding reported (and evidence-checked) during the deep review. */
  | { type: 'finding'; finding: AdvisorFinding }
  /** Rule outcomes reported as the deep review works through categories. */
  | { type: 'ruleStatus'; results: AdvisorRuleResult[] }
  | { type: 'summary'; text: string }
  | { type: 'error'; text: string }
  | { type: 'done'; ok: boolean }
  /** A chunk of a streamed inline "Explain this finding" answer, routed by explainId. `reset` discards the text so far (narration before a tool call). */
  | { type: 'explainDelta'; explainId: string; text: string; reset?: boolean }
  /** Terminal marker for an inline explanation (ok false carries error). */
  | { type: 'explainDone'; explainId: string; ok: boolean; error?: string }
  /** One re-check outcome from a Verify run, routed by verifyId. */
  | { type: 'verdict'; verifyId: string; verdict: AdvisorVerdict }
  /** Terminal marker for a Verify run (ok false carries error). */
  | { type: 'verifyDone'; verifyId: string; ok: boolean; error?: string }

/** Envelope so the renderer can route advisor events to the right project. */
export interface AdvisorEventEnvelope {
  projectId: string
  event: AdvisorEvent
}

/** Per-project chat configuration (model, reasoning effort and tiers). */
export interface ChatOptions {
  /** Copilot model id (`--model`); 'auto' or undefined lets Copilot pick. */
  model?: string
  /** Reasoning effort (`--effort`). */
  effort?: ReasoningEffort
  /** With Auto, what it optimizes for. */
  autoTier?: string
  /** With a model that offers several, its context window. */
  contextTier?: ContextTier
}

/** The model a one-off Advisor run uses (Explain, Verify). */
export interface AdvisorModelChoice {
  model?: string
  effort?: string
  autoTier?: string
  contextTier?: string
}

/**
 * A clickable starter prompt shown on the empty Build chat: a single emoji glyph
 * plus one plain-language idea the user can click to prefill the composer.
 * Blank projects get built-in app ideas. Code-based ideas are opt-in.
 */
export interface Suggestion {
  icon: string
  text: string
}

/** A generated (or cached) set of starter suggestions for one project. */
export interface SuggestionSet {
  /** True when Copilot returned a usable, non-empty list. */
  ok: boolean
  suggestions: Suggestion[]
  /** Signature of the code these were generated from (cache invalidation). */
  fingerprint?: string
}

/**
 * A persisted chat message. This is the durable shape written to disk per
 * project so a conversation survives app restarts (the Copilot session id is
 * persisted separately on the project). The renderer's live message type adds
 * transient fields (turnId, pending) on top of this.
 */
export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  tools: ChatToolCall[]
  /**
   * Ordered prose/tool slices for an assistant turn (interleaved as they
   * streamed). When present, the UI renders these in order; otherwise it falls
   * back to grouping `tools` then `text` (e.g. for legacy stored turns).
   */
  segments?: ChatSegment[]
  /** Error text shown on a failed turn, if any. */
  error?: string
  /** Number of screenshots that were attached to this (user) message. */
  attachments?: number
  /** Thumbnail data URLs for screenshots attached to this (user) message. */
  attachmentThumbs?: string[]
  /**
   * True when this assistant turn was still streaming when the app closed or
   * crashed. Persisted only for the in-flight turn so it can be detected on the
   * next launch and offered for "resume" (re-run the prompt); cleared once the
   * turn completes normally.
   */
  interrupted?: boolean
  /** Wall-clock duration of the assistant turn, in ms. Set when the turn finishes. */
  elapsedMs?: number
  /** What Copilot Fusion chose for this assistant turn, on a Fusion tier. */
  fusion?: ChatFusion
  /** Epoch ms the message was created (shown as its timestamp). */
  createdAt?: number
  /** Durable Plan-mode artifact owned by this assistant turn, when present. */
  plan?: ChatPlanArtifact
  /**
   * Standalone clarifying questions raised by the `ask_user` tool during an
   * Agent-mode turn (no Plan artifact). Rendered as inline question cards on
   * this assistant turn and answered via `chat_resolve_question`.
   */
  questions?: ChatPlanQuestion[]
  /** The supporting items review cards this assistant turn showed, as they ended. */
  supportingReviews?: SupportingReview[]
  /** The elements a (user) message picked in the preview with Touch Up, shown as chips. */
  picks?: ChatPickRef[]
  /** The Advisor findings a (user) message handed to Copilot, shown as a card in the transcript. */
  advisor?: ChatAdvisorSummary
  /** The Fabric data a (user) message asked Copilot to connect, shown as chips in the transcript. */
  data?: ChatDataRef[]
  /** The Microsoft Foundry models a (user) message asked Copilot to call, shown as chips. */
  models?: ChatModelRef[]
  /** Files and folders on this computer a (user) message gave Copilot to read, shown as chips. */
  files?: ChatFileRef[]
  /**
   * The prompt Copilot received when it differs from `text` (picked elements'
   * details, or a hand-off's full instructions); re-sent by Retry / Try again /
   * Resume.
   */
  prompt?: string
  /**
   * The id an assistant turn's events streamed under. Kept with a finished
   * turn because Collect training data records the turn by it, so the turn can
   * still be rated after a restart.
   */
  turnId?: string
  /** The user stopped this assistant turn, so its work may be unfinished. */
  stopped?: boolean
  /** For an assistant turn that can be undone: the commit with the app's files as it started. */
  before?: string
  /** The commit with the app's files as the turn left them. It's known a moment
   *  after the turn ends, and undoing the turn checks that nothing changed since. */
  after?: string
  /** The version that undid the turn, while it's undone. */
  undone?: string
}

/** An element a message picked in the preview, as its chip shows it. */
export interface ChatPickRef {
  /** Its number, as the preview showed it. */
  n: number
  label: string
  /** Index of its picture in the message's `attachmentThumbs`. */
  shot?: number
}

/** Fabric data a message carried, as its chip shows it. */
export interface ChatDataRef {
  name: string
  type: FabricDataItemType
  workspace: string
  /** A semantic model's uses, when it isn't DAX queries alone. */
  uses?: DataUse[]
}

/** How an app uses a semantic model: DAX queries, or plain-language questions with Fabric IQ. */
export type DataUse = 'dax' | 'questions'

/** A Microsoft Foundry model a message carried, as its chip shows it. */
export interface ChatModelRef {
  deployment: string
  model: string
  resource: string
  format?: string
  /** The app calls it with the resource's key, stored as a secret. */
  key?: boolean
}

/** A file or folder on this computer a message gave Copilot to read. */
export interface ChatFileRef {
  path: string
  dir: boolean
}

/* ------------------------------------------------------------------ *
 * App gallery
 * ------------------------------------------------------------------ */

/** The Azure CLI's signed-in account, which the gallery reads with. */
export interface GalleryAccount {
  user?: string
  tenantId?: string
}

/** The project on this computer that publishes to a gallery app. */
export interface GalleryLocal {
  projectId: string
  projectName: string
}

/** The team workspace a gallery app belongs to. */
export interface GalleryTeam {
  /** The local team workspace's id. */
  workspaceId: string
  name: string
  /** A teammate's preview, rather than the team's published app. */
  preview: boolean
}

/** One Rayfin app (a Fabric `AppBackend` item) the Azure CLI's account can open. */
export interface GalleryApp {
  /** The Fabric item id. */
  id: string
  name: string
  description?: string
  workspaceId: string
  workspaceName: string
  /** The app's page in the Fabric portal. */
  portalUrl: string
  /** The app's own address, when a project on this computer records it. */
  hostingUrl?: string
  local?: GalleryLocal
  team?: GalleryTeam
  /**
   * The account can change the app: it's an Admin, Member or Contributor of
   * the app's workspace. Absent when Fabric didn't say.
   */
  canEdit?: boolean
}

/** Every app the account can open, A to Z. */
export interface GalleryResult {
  ok: boolean
  /** Reading needs an Azure sign-in (missing, expired or rejected). */
  needsAz?: boolean
  error?: string
  apps: GalleryApp[]
  account?: GalleryAccount
  /** More apps than the gallery reads at once. */
  truncated?: boolean
}

/** What Fabric says about an app's latest publish. */
export interface GalleryStatus {
  id: string
  /** The app's own address, once it has published its pages. */
  hostingUrl?: string
  /** When it last published successfully (ISO 8601). */
  publishedAt?: string
  /** Its latest publish, when Fabric says. */
  deployState?: 'in-progress' | 'completed' | 'failed'
  /** Fabric couldn't say: no access to the app's status, or the read failed. */
  unknown?: boolean
}

/** What describing a project's published app came to (`gallery.describe`). */
export interface GalleryDescribeResult {
  ok: boolean
  /** The app's description now: the one it had, or the one just written. */
  description?: string
  /** It had a description already, which it keeps. */
  kept?: boolean
  error?: string
}

/* ------------------------------------------------------------------ *
 * Preview pane (embedded native webview)
 * ------------------------------------------------------------------ */

/**
 * CSS-pixel rectangle relative to the renderer's visual viewport. `pixelRatio`
 * maps it to native physical pixels, including display/browser/pinch zoom.
 * Without `pixelRatio`, coordinates retain the legacy native logical units.
 */
export interface PreviewBounds {
  x: number
  y: number
  width: number
  height: number
  pixelRatio?: number
}

/** Navigation state of the preview webview, pushed on the `preview:nav` event. */
export interface PreviewNavState {
  /** Current committed main-frame URL. */
  url: string
  /** True while a document load is in flight. */
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
}

/**
 * A request from the Fabricator agent (its in-process `fabricator_*` tools) for
 * the renderer to surface the preview pane, pushed on the `preview:agent` event.
 * Lets a deploy/navigate/screenshot tool make the preview visible even when the
 * user has the chat pane focused.
 */
export interface PreviewAgentEvent {
  /** Currently only `show`: bring the preview into view (optionally at `url`). */
  action: 'show'
  /** The live URL the agent is pointing the preview at, when known. */
  url?: string
}

/* ------------------------------------------------------------------ *
 * Help assistant
 * ------------------------------------------------------------------ */

/** Where a journal entry came from, used to group the activity journal. */
export type ErrorArea =
  | 'setup'
  | 'auth'
  | 'chat'
  | 'preview'
  | 'deploy'
  | 'git'
  | 'team'
  | 'advisor'
  | 'project'
  | 'ui'
  | 'app'

/** How an error reached the user. Omitted for `info` entries, which aren't shown. */
export type ErrorSurface = 'toast' | 'inline' | 'boundary' | 'unhandled' | 'backend' | 'panic'

/**
 * How much a journal entry matters. `info` records something that went right
 * (or merely happened); `warn` and `error` record trouble.
 */
export type ActivityLevel = 'info' | 'warn' | 'error'

/**
 * One entry in the activity journal the Help assistant reads.
 *
 * Successes are recorded alongside failures on purpose: without them a journal
 * of nothing but errors makes a healthy app look broken, and a problem the user
 * already solved looks like it is still happening.
 */
export interface ErrorReport {
  /** Defaults to `error`. */
  level?: ActivityLevel
  area: ErrorArea
  /**
   * A stable dotted name for what happened, e.g. `deploy.succeeded` or
   * `auth.signin.failed`. Lets the assistant match a later success to an
   * earlier failure instead of comparing prose.
   */
  event?: string
  /** Only meaningful for `warn`/`error`; ignored otherwise. */
  surface?: ErrorSurface
  /** The text the user saw, or a one-line note about what happened. */
  message: string
  /** The operation involved, e.g. `deploy_run`. */
  operation?: string
  /** A stack trace, stderr, or other context. */
  detail?: string
  projectId?: string
  /**
   * True when this came from a development build run from source. Those are a
   * developer's own half-finished edits, not faults in the installed app, so
   * the Help assistant discounts them.
   */
  dev?: boolean
}

/**
 * A safe app operation the Help assistant offered, shown as a button under its
 * answer. Every id maps to something the user could already do from the UI.
 */
export interface HelpAction {
  id:
    | 'open-docs'
    | 'open-project'
    | 'open-home'
    | 'share-app'
    | 'open-team-access'
    | 'open-advisor'
    | 'open-code'
    | 'run-doctor'
    | 'refresh-fabric-auth'
    | 'sign-in-copilot'
    | 'export-diagnostics'
    | 'open-logs'
    | 'report-issue'
    | 'open-settings'
    | 'open-accounts'
  label: string
  /** Set for `open-docs` only. */
  url?: string
  /** Set for `open-project` only: the id of the project to open. */
  target?: string
}

/**
 * A bug report or feature request the assistant wrote from what it found, ready
 * for the user to review and submit. A bug report also carries version and
 * system details.
 */
export interface HelpIssueDraft {
  /** Decides the title prefix and the GitHub label. */
  kind: 'bug' | 'feature'
  title: string
  /** Markdown body, in the user's voice. */
  body: string
}

/** A documentation page an answer rests on. */
export interface HelpCitation {
  title: string
  url: string
}

/** One finished exchange, replayed to give the next question its context. */
export interface HelpTurn {
  question: string
  answer: string
}

/** A completed answer. */
export interface HelpAnswer {
  text: string
  actions: HelpAction[]
  citations: HelpCitation[]
  /** A bug report the assistant wrote for this answer, when it drafted one. */
  issue?: HelpIssueDraft
  elapsedMs: number
}

/**
 * The message a stopped Help turn returns, so the overlay can tell a deliberate
 * stop apart from a failure. Must match `commands::help::STOPPED` in Rust.
 */
export const HELP_STOPPED = 'Stopped.'

/**
 * The Help conversation as the overlay saved it, plus when. The shape of
 * `exchanges` is owned by the renderer and stored opaquely, so adding a field
 * to the UI never silently drops it.
 */
export interface HelpSavedSession {
  /** RFC 3339 timestamp of the last save. */
  savedAt: string
  /** The renderer's conversation, as it was handed over. */
  data: unknown
}

/** One question for the Help assistant. */
export interface HelpAskRequest {
  /** Routes the streamed events back to the question that produced them. */
  askId: string
  question: string
  projectId?: string
  /** Files and folders the user attached, which become readable for this turn. */
  attachments?: string[]
  /**
   * What is true right now — signed-in accounts, tool readiness, the open
   * project. The journal says what happened; these say where things stand, so
   * the assistant can tell a resolved problem from a live one.
   */
  facts?: string[]
  /**
   * Which screen the user is on. Gates the actions the assistant may offer, so
   * it never produces a button that does nothing from where they are standing.
   */
  surface?: 'setup' | 'home' | 'project'
  /** The conversation so far, replayed so follow-up questions have context. */
  history?: HelpTurn[]
  model?: string
}

/** What the assistant has cached to reason from. */
export interface HelpGrounding {
  /** Fabricator's own source is available. */
  sourceReady: boolean
  /** The documentation mirror is available. */
  docsReady: boolean
  /** The release notes are mirrored and current for the running version. */
  notesReady: boolean
  /** The git ref the cached source came from, e.g. `v1.9.5`. */
  reference?: string
  /** True when the cached source matches the running build exactly. */
  pinned: boolean
}

/** Streamed Help events, tagged by `type`. */
export type HelpEvent =
  | { type: 'delta'; text: string }
  | { type: 'activity'; tool: ChatToolCall }
  | { type: 'action'; action: HelpAction }
  | { type: 'citation'; citation: HelpCitation }
  | { type: 'issue'; issue: HelpIssueDraft }
  | { type: 'done'; answer: HelpAnswer }
  | { type: 'error'; message: string }

export interface HelpEventEnvelope {
  /** Routes the event to the question that produced it. */
  askId: string
  event: HelpEvent
}

/* ------------------------------------------------------------------ *
 * Ask your apps (experimental; ExperimentFlags.askApps)
 *
 * Fabricator keeps an index of the projects on this computer: what the
 * renderer reads from their files (AskAppFacts) and a summary Copilot writes
 * from it. An agent answers questions from the apps that fit, reading
 * a published app's data in Fabric as the user, or the local data of an app
 * that was never published (or whose published app doesn't accept
 * Fabricator's sign-in). It changes an app's data, and runs its functions,
 * only after the user approves each call.
 * ------------------------------------------------------------------ */

/** A field of an entity, as Ask knows it. */
export interface AskField {
  name: string
  /** The field decorator's type: `text`, `int`, `date`, `relation`… */
  type: string
  optional?: boolean
  /** A `@set(...)` field's values. */
  values?: string[]
  /** A relation's entity, and whether it holds many. */
  to?: string
  many?: boolean
}

/** An entity, with the name of its list query in the data API. */
export interface AskEntity {
  name: string
  /** Its list query, such as `orders`: the entity's name, plural, first letter lowercase. */
  root: string
  fields: AskField[]
  /** Who can read its rows, in a few words. */
  access?: string
}

export interface AskFunction {
  name: string
  /** The handler's parameters and return type, as written. */
  signature?: string
}

export interface AskConnector {
  name: string
  /** `fabric-semanticmodel`, `fabric-warehouse`… */
  type: string
  operations: string[]
  /** A SQL source connector's entities, read through its own GraphQL. */
  entities?: AskEntity[]
}

/** What the renderer reads from a project's files for Ask. */
export interface AskAppFacts {
  entities: AskEntity[]
  functions: AskFunction[]
  connectors: AskConnector[]
  /** The `rayfin.yml` services that are on. */
  services: string[]
  /** `rayfin.yml` turns on `services.auth.fabric.externalEntraExchange`. */
  entraExchange: boolean
  /** The start of the README. */
  readme?: string
}

/**
 * Where Ask reads an app's data: its published app, its local data (never
 * published), its local data because the published app doesn't accept
 * Fabricator's sign-in (`needsSetup`), or nothing (`noData`).
 */
export type AskAppState = 'published' | 'local' | 'needsSetup' | 'noData'

/** Why a published app doesn't accept Fabricator's sign-in. */
export type AskSetupReason = 'exchangeOff' | 'exchangeRefused'

/** One app in Ask's index. */
export interface AskApp {
  projectId: string
  name: string
  state: AskAppState
  setupReason?: AskSetupReason
  /** What Copilot wrote the app is for. */
  summary?: string
  /** Questions Copilot wrote the app's data can answer. */
  questions?: string[]
  /** Copilot is writing its summary, or will. */
  summarizing?: boolean
  entities: number
  functions: number
  connectors: number
  hostingUrl?: string
  portalUrl?: string
  publishedAt?: string
  /** When its files were last read. */
  indexedAt: string
}

export interface AskIndexStatus {
  apps: AskApp[]
  /** Summaries being written, or waiting to be. */
  summarizing: number
}

/** An earlier exchange, replayed with a follow-up question. */
export interface AskTurn {
  question: string
  answer: string
  /** The ids of the files attached to it. */
  files?: string[]
}

export interface AskRequest {
  /** Routes the streamed events back to the question. */
  askId: string
  question: string
  history?: AskTurn[]
  model?: string
  effort?: string
  /** The ids of the files attached to the question. */
  files?: string[]
  /** The model can't see pictures: none are sent with the question. */
  noImages?: boolean
}

/**
 * A file the user attached to a question. Ask keeps a copy of it, reads its
 * text, and shows it by `url`.
 */
export interface AskFile {
  id: string
  /** Its name, as attached. */
  name: string
  kind: AskMediaKind
  mime: string
  size: number
  addedAt: string
  /** Characters of text Ask read from it. */
  text?: number
  /** Its pages, slides or sheets. */
  parts?: number
  partKind?: 'pages' | 'slides' | 'sheets'
  /** Pictures of it the model sees. */
  pictures?: number
  /** The renderer is still to read it (a PDF's text, or a picture made small enough). */
  preparing?: boolean
  url?: string
}

/** What the renderer read of an attached file, for Ask to keep. */
export interface AskPrepared {
  /** A PDF's text, a page at a time. */
  pages?: string[]
  /** Pictures for the model to see: PNG, JPEG or WebP data URLs. */
  pictures?: string[]
  /** Why it couldn't be read. */
  failed?: string
}

/** What attaching files did. */
export interface AskFilesAdded {
  files: AskFile[]
  /** Why the others weren't attached. */
  problems: string[]
}

/** An app an answer read. */
export interface AskSource {
  projectId: string
  name: string
  source: 'published' | 'local'
  /** Its local data, because its published app doesn't accept Fabricator's sign-in. */
  fallback?: boolean
  /** The connector read: data in Fabric, the same whichever way the app is read. */
  connector?: string
  hostingUrl?: string
}

export interface AskAnswer {
  text: string
  sources: AskSource[]
  /** What it shows: pictures, audio, video, documents and charts. */
  attachments?: AskAttachment[]
  elapsedMs: number
}

/** What a thing an answer shows is. */
export type AskMediaKind = 'image' | 'audio' | 'video' | 'pdf' | 'text' | 'document' | 'chart'

export interface AskChartSeries {
  name: string
  /** One per point; null where the row had no value. */
  values: (number | null)[]
}

/** A chart Ask drew from rows it read. */
export interface AskChart {
  kind: 'bar' | 'line' | 'area' | 'pie' | 'scatter'
  xLabel?: string
  yLabel?: string
  /** Each point's category, or its number on a scatter chart. */
  x: (string | number)[]
  series: AskChartSeries[]
  stacked?: boolean
  horizontal?: boolean
  format?: 'number' | 'percent' | 'currency'
  /** The ISO 4217 code of a currency format. */
  currency?: string
}

/**
 * Something an answer shows inline: its text places it with
 * `![title](attachment:<id>)`. A file loads from Fabricator's `askmedia`
 * scheme, by a URL Fabricator signed.
 */
export interface AskAttachment {
  id: string
  kind: AskMediaKind
  title: string
  caption?: string
  /** An app's project file, a file on the web, or the data Ask read (a chart). */
  from: 'project' | 'web' | 'data'
  projectId?: string
  app?: string
  url?: string
  /** The file's name (its project path, for a project's file), size and type. */
  name?: string
  size?: number
  mime?: string
  /** A web file's address. */
  webUrl?: string
  /** A web file no app named: it loads only once the user asks. */
  askFirst?: boolean
  /** The picture for audio, or for a video before it plays. */
  cover?: { url: string; askFirst?: boolean }
  chart?: AskChart
}

/** A call waiting for the user's approval. */
export interface AskApproval {
  id: string
  projectId: string
  appName: string
  /**
   * `change` is a change to the app's data: one GraphQL mutation. `upload`
   * puts an attached file into the app's storage.
   */
  kind: 'function' | 'connector' | 'change' | 'upload'
  /**
   * The function, `<connector>.<operation>`, the mutations a change makes, or
   * where an upload puts the file (`<folder>/<path>`).
   */
  target: string
  /** A function's input, a change's variables, or the fields an upload stores with the file. */
  input: unknown
  /** A change's GraphQL mutation. */
  document?: string
  /** The file an upload puts into the app. */
  file?: AskFile
  /** Why the agent wants to run it. */
  reason: string
  source: 'published' | 'local'
  /** The app is published, but this runs on its local backend. */
  fallback?: boolean
}

export type AskApprovalOutcome = 'approved' | 'declined' | 'expired'

/** Streamed Ask events, tagged by `type`. */
export type AskEvent =
  | { type: 'delta'; text: string }
  | { type: 'activity'; tool: ChatToolCall }
  | { type: 'source'; source: AskSource }
  | { type: 'attachment'; attachment: AskAttachment }
  | { type: 'approval'; approval: AskApproval }
  | { type: 'approval-settled'; id: string; outcome: AskApprovalOutcome }
  | { type: 'done'; answer: AskAnswer }
  | { type: 'error'; message: string }

export interface AskEventEnvelope {
  askId: string
  event: AskEvent
}

/** The message a stopped question fails with. */
export const ASK_STOPPED = 'Stopped.'

/* ------------------------------------------------------------------ *
 * Terminal
 * ------------------------------------------------------------------ */

/** A shell the project terminal can run. */
export interface TerminalShell {
  /** `pwsh`, `powershell`, `cmd`, `git-bash`, or a Unix shell's name (`zsh`). */
  id: string
  /** As the shell picker lists it: "PowerShell", "Command Prompt", "zsh". */
  name: string
  /** Its executable. */
  path: string
  /** What a new terminal runs unless another is chosen. */
  default: boolean
}

/** A terminal to start in a project's folder. */
export interface TerminalSpawnRequest {
  /** Chosen by the renderer (a UUID), so keystrokes can go to it before it has started. */
  id: string
  projectId: string
  /** A {@link TerminalShell} id; the default when absent or no longer installed. */
  shell?: string
  cols: number
  rows: number
}

/** A terminal that started. */
export interface TerminalInfo {
  id: string
  shellId: string
  shellName: string
  /** The folder it started in: the project's. */
  cwd: string
  pid: number | null
  /** Windows' build number, which decides how xterm.js treats ConPTY; null elsewhere. */
  windowsBuild: number | null
}

/** What a terminal streams while it runs: what the shell prints, then how it ended. */
export type TerminalEvent = { kind: 'output'; data: string } | { kind: 'exit'; code: number | null }

/**
 * The project terminal: shells in pseudoterminals (ConPTY on Windows), started
 * in a project's folder with its own command-line tools first on `PATH`.
 */
export interface TerminalApi {
  /** The shells on this computer, the default first. */
  shells: () => Promise<TerminalShell[]>
  /** Start a terminal. Its output, then its exit, go to `onEvent`. */
  spawn: (
    request: TerminalSpawnRequest,
    onEvent: (event: TerminalEvent) => void
  ) => Promise<TerminalInfo>
  /** Type into a terminal: keystrokes, a paste, or the terminal's replies. */
  write: (id: string, data: string) => Promise<void>
  resize: (id: string, cols: number, rows: number) => Promise<void>
  /** Hold a terminal's output while the panel catches up, or let it flow again. */
  pause: (id: string, paused: boolean) => Promise<void>
  /** End a terminal's shell and what it started; its exit still arrives. */
  kill: (id: string) => Promise<void>
  /** End a project's terminals, or every terminal (a page that loaded again has none). */
  killAll: (projectId?: string) => Promise<void>
}

/* ------------------------------------------------------------------ *
 * IPC channels
 * ------------------------------------------------------------------ */

export const IpcChannels = {
  ping: 'app:ping',
  getVersions: 'app:getVersions',
  openExternal: 'app:openExternal',
  openLogs: 'app:openLogs',
  relaunch: 'app:relaunch',

  updateCheck: 'app:updateCheck',
  updateDownload: 'app:updateDownload',
  updateInstall: 'app:updateInstall',

  doctorCheck: 'doctor:check',
  doctorInstall: 'doctor:install',
  doctorInstallAll: 'doctor:installAll',

  authStatus: 'auth:status',
  authLoginCopilot: 'auth:loginCopilot',
  authLoginRayfin: 'auth:loginRayfin',
  authRefreshRayfin: 'auth:refreshRayfin',
  authLoginAz: 'auth:loginAz',
  authLogoutCopilot: 'auth:logoutCopilot',
  authLogoutRayfin: 'auth:logoutRayfin',
  authLogoutAz: 'auth:logoutAz',

  githubStatus: 'github:status',
  githubLogin: 'github:login',
  githubListRepos: 'github:listRepos',
  azureListRepos: 'azure:listRepos',
  repositoriesClone: 'repositories:clone',
  projectsSelectApps: 'projects:selectApps',

  fabricWorkspaces: 'fabric:workspaces',
  fabricDeleteApps: 'fabric:deleteApps',

  projectsState: 'projects:state',
  projectsTemplates: 'projects:templates',
  projectsCommunityTemplates: 'projects:communityTemplates',
  projectsPickFolder: 'projects:pickFolder',
  projectsPickWorkspaceRoot: 'projects:pickWorkspaceRoot',
  projectsSetWorkspaceRoot: 'projects:setWorkspaceRoot',
  projectsCreate: 'projects:create',
  projectsOpen: 'projects:open',
  projectsSetActive: 'projects:setActive',
  projectsRename: 'projects:rename',
  projectsSetWorkspace: 'projects:setWorkspace',
  projectsRemove: 'projects:remove',
  projectsGitStatus: 'projects:gitStatus',
  projectsGitCommit: 'projects:gitCommit',
  projectsGitLog: 'projects:gitLog',
  projectsGitChanges: 'projects:gitChanges',
  projectsGitFileDiff: 'projects:gitFileDiff',
  projectsGitCompareChanges: 'projects:gitCompareChanges',
  projectsGitCompareFileDiff: 'projects:gitCompareFileDiff',
  projectsGitFileLog: 'projects:gitFileLog',
  projectsGitRevert: 'projects:gitRevert',
  projectsGitRemoteStatus: 'projects:gitRemoteStatus',
  projectsGitDivergence: 'projects:gitDivergence',
  projectsGitPull: 'projects:gitPull',
  projectsGitPush: 'projects:gitPush',
  projectsFilesTree: 'projects:filesTree',
  projectsFilesRead: 'projects:filesRead',

  rayfinVersions: 'rayfin:versions',

  skillsList: 'skills:list',
  skillsSet: 'skills:set',
  skillsSource: 'skills:source',

  chatSend: 'chat:send',
  chatCancel: 'chat:cancel',
  chatReset: 'chat:reset',
  chatHistory: 'chat:history',
  chatSaveHistory: 'chat:saveHistory',
  chatSetOptions: 'chat:setOptions',

  screenshotSave: 'screenshot:save',
  screenshotCleanup: 'screenshot:cleanup',

  deployRun: 'deploy:run',
  deployStatus: 'deploy:status',
  deployHasChanges: 'deploy:hasChanges',
  deployPending: 'deploy:pending',
  deployList: 'deploy:list',
  deploySwitch: 'deploy:switch',
  deploySetName: 'deploy:setName',
  deployReconcile: 'deploy:reconcile',

  settingsGet: 'settings:get',
  settingsSet: 'settings:set',

  // main -> renderer events
  procLog: 'proc:log',
  chatEvent: 'chat:event',
  advisorEvent: 'advisor:event',
  helpEvent: 'help:event',
  askIndex: 'ask:index',
  askEvent: 'ask:event',
  previewNav: 'preview:nav',
  previewAgent: 'preview:agent',
  updateProgress: 'update:progress',
  deleteProgress: 'delete:progress',
  zipProgress: 'zip:progress',
  exportOpened: 'export:opened',
  trainingProgress: 'training:progress',
  trainingExportProgress: 'training:export-progress',
  pipelineRun: 'pipeline:run',
  kaizenEvent: 'kaizen:event',
  appsState: 'apps:state',
  appsLog: 'apps:log',
  appsProgress: 'apps:progress',
  appsChanged: 'apps:changed',
  appsWindow: 'apps:window',
  securityEvent: 'security:event',
  teamProgress: 'team:progress',
  teamDiagnosis: 'team:diagnosis',
  devState: 'dev:state',
  localState: 'local:state',
  localLog: 'local:log'
} as const

export type IpcChannel = (typeof IpcChannels)[keyof typeof IpcChannels]

/** Outcome of "Open in VSCode": whether the editor actually launched. */
export interface OpenInEditorResult {
  /** True when VS Code's `code` CLI was found and launched on the folder. */
  opened: boolean
  /** True when we fell back to revealing the folder in the OS file manager. */
  revealedFolder?: boolean
}

/* ------------------------------------------------------------------ *
 * Renderer-facing API (exposed via preload contextBridge as window.api)
 * ------------------------------------------------------------------ */

export interface RayfinStudioApi {
  pipelines: import('./pipelines').PipelinesApi
  kaizen: import('./kaizen').KaizenApi
  ping: () => Promise<string>
  getVersions: () => Promise<AppVersions>
  /** Open a URL in the user's default browser. */
  openExternal: (url: string) => Promise<void>
  /** Open the logs folder (userData/logs) in the OS file manager; returns its path. */
  openLogs: () => Promise<string>
  /**
   * Chat-session diagnostics captured for bug reports (metadata by default; full
   * capture is opt-in via {@link AppSettings.fullDiagnostics}).
   */
  diagnostics: {
    /**
     * Build a single consolidated diagnostics file (environment + recent errors
     * + recent chat-turn diagnostics + crash/hang log tail), reveal it in the OS
     * file manager, and return its path so it can be attached to a bug report.
     */
    export: () => Promise<string>
    /**
     * Append one error to the journal the Help assistant reads. Best-effort:
     * recording an error must never fail the operation that was already
     * failing, so this never rejects.
     */
    record: (report: ErrorReport) => Promise<void>
  }
  /**
   * Open the project folder in VS Code (`code <dir>`). When VS Code's CLI isn't
   * found, the project folder is revealed in the OS file manager instead and
   * `opened` is false, so the UI can nudge the user to install VS Code.
   */
  openInEditor: (id: string) => Promise<OpenInEditorResult>
  /** Restart the app (used to pick up newly installed Node/Git on PATH). */
  relaunch: () => Promise<void>
  /**
   * Show the main window. It starts hidden, and the renderer calls this once its
   * first screen is on the page so a launch never shows an empty window.
   * `background` (`#rrggbb`) is that screen's colour. Later calls do nothing.
   */
  revealWindow: (background?: string) => Promise<void>
  /**
   * Files and folders dragged onto Fabricator's window from the OS. The page
   * gets no drag events of its own for them (the window takes the drop to
   * learn their paths), so a drop target hit-tests `point` itself. Returns an
   * unsubscribe fn.
   */
  onFileDrop: (cb: (event: FileDropEvent) => void) => () => void

  /** In-app auto-update (Tauri updater, backed by GitHub Releases). */
  updates: {
    /** Check for a newer release without downloading it. */
    check: () => Promise<AppUpdateInfo | null>
    /** Download the pending update in the background (streams progress). */
    download: () => Promise<AppUpdateInfo | null>
    /** Install the downloaded update and restart the app. */
    install: () => Promise<void>
    /** What has to end before the update can install, if anything. */
    waitsFor: () => Promise<UpdateWaitsFor | null>
    /** Subscribe to background download progress; returns an unsubscribe fn. */
    onProgress: (cb: (progress: UpdateProgress) => void) => () => void
  }

  doctor: {
    check: () => Promise<DoctorReport>
    /** Install one auto-installable tool (npm: rayfin/copilot, system: node/git). */
    install: (id: ToolId) => Promise<InstallResult>
    /**
     * Install every missing required tool in dependency order. Installs system
     * tools first. Detected tools with failed checks are not reinstalled.
     * Successful system installs return requiresRelaunch.
     */
    installAll: () => Promise<InstallResult>
  }

  auth: {
    status: () => Promise<AuthStatus>
    /**
     * Verify only `providers`; the others are omitted from the result. Lets a
     * caller show each sign-in as soon as it's known instead of waiting for the
     * slowest one (the Fabric check runs a project's Rayfin CLI).
     */
    check: (providers: AuthProvider[]) => Promise<Partial<AuthStatus>>
    loginCopilot: (host?: string) => Promise<ProcResult>
    loginRayfin: (tenant?: string, projectId?: string) => Promise<ProcResult>
    /** Explicitly reset the shared CLI credentials, sign in, and verify Fabric access. */
    refreshRayfin: (projectId: string, tenant?: string) => Promise<ProcResult>
    /**
     * Sign in to Azure (`tenant`: an organization's id or domain). Accounts already
     * signed in stay signed in; this one becomes the Azure CLI's current account.
     */
    loginAz: (tenant?: string) => Promise<ProcResult>
    logoutCopilot: () => Promise<ProcResult>
    /** Sign the Fabric account in use out; another signed-in account takes over. */
    logoutRayfin: () => Promise<ProcResult>
    /** Sign the Azure CLI's current account out; another signed-in account takes over. */
    logoutAz: () => Promise<ProcResult>
  }

  /** Several Microsoft Fabric and Azure CLI accounts on this computer. */
  accounts: {
    /** Every Fabric account signed in here, the one in use first. */
    fabric: () => Promise<FabricAccountsResult>
    /**
     * Sign in to another Fabric account and use it (streams on `login:rayfin`).
     * `tenant` picks the organization; `projectId` whose Rayfin CLI to run.
     */
    addFabric: (tenant?: string, projectId?: string) => Promise<ProcResult>
    /** Use another signed-in Fabric account for deploys, sharing and secrets. */
    useFabric: (id: string) => Promise<ProcResult>
    /** Sign a Fabric account out (streams on `logout:rayfin`). */
    signOutFabric: (id: string, projectId?: string) => Promise<ProcResult>
    /** Every account the Azure CLI is signed in to, the current one first. */
    azure: () => Promise<AzureAccountsResult>
    /** Make another signed-in account the Azure CLI's current one. */
    useAzure: (user: string, subscription: string) => Promise<ProcResult>
    /** Sign an account out of the Azure CLI (streams on `logout:az`). */
    signOutAzure: (user: string) => Promise<ProcResult>
  }

  /** Optional GitHub integration (backed by the `gh` CLI) for cloning repos. */
  github: {
    /** gh CLI availability + sign-in state. */
    status: (account?: string) => Promise<GithubStatus>
    /** Launch an external terminal running `gh auth login --web` (browser flow). */
    login: () => Promise<ProcResult>
    /**
     * Every account the GitHub CLI is signed in to, on github.com and on GitHub
     * Enterprise (`<name>.ghe.com`) hosts: github.com's first, each host's active one first.
     */
    accounts: () => Promise<GithubAccountsResult>
    /**
     * Open a terminal to sign in to another account, on github.com or `host` (a
     * GitHub Enterprise host such as `contoso.ghe.com`); poll {@link accounts}.
     * The CLI's active account stays the same.
     */
    addAccount: (host?: string) => Promise<ProcResult>
    /** Make an account ({@link GithubAccount.id}) the CLI's active one on its host. */
    switchAccount: (login: string) => Promise<ProcResult>
    /** Remove an account's ({@link GithubAccount.id}'s) sign-in from the GitHub CLI on this computer. */
    signOutAccount: (login: string) => Promise<ProcResult>
    /** List the signed-in user's repositories. */
    listRepos: (account: string, page: number) => Promise<CloneReposResult>
    /** Where `account` (the CLI's active account when absent) can create repositories: itself, then its organizations. */
    owners: (account?: string) => Promise<TeamOwnersResult>
    /**
     * Whether `owner/name` can take a new project repository: a valid name that's
     * free, or an empty repository `account` can push to (which it then uses).
     */
    checkRepo: (account: string, owner: string, name: string) => Promise<ProjectNameCheck>
    /**
     * Create a GitHub repository for a project with its own git history and no
     * remote yet, push its versions, and remember `request.account` for getting
     * and pushing its changes.
     */
    createRepo: (projectId: string, request: GithubRepoRequest) => Promise<GithubRepoResult>
  }

  repositories: {
    /** Browse an organization or one project, anonymously or with the chosen Azure CLI account. */
    listAzureRepos: (organization: string, project: string, account?: AzureRepoAccount) => Promise<CloneReposResult>
    clone: (provider: CloneProvider, input: string, options: CloneOptions) => Promise<CloneResult>
    /** Stop the clone in progress; its `clone` then resolves `cancelled`. False when nothing is cloning. */
    cancelClone: () => Promise<boolean>
  }

  fabric: {
    /** List the signed-in user's Fabric workspaces (with capacity / F-SKU info). */
    listWorkspaces: () => Promise<FabricWorkspacesResult>
    /** List eligible (F-SKU / P-SKU) capacities the user can create a workspace on. */
    listCapacities: () => Promise<FabricCapacitiesResult>
    /**
     * Create + assign a new workspace to `capacityId`; region follows the
     * capacity. An empty `capacityId` creates a Pro workspace when the
     * project's Rayfin supports it.
     */
    createWorkspace: (name: string, capacityId: string) => Promise<FabricCreateWorkspaceResult>
    /**
     * Delete the project's deployed app(s) from Fabric (the Fabric items behind
     * its recorded deployments). Used when removing a project so the Fabric side
     * is cleaned up too. Never throws — reports per-deployment failures.
     */
    deleteApps: (projectId: string) => Promise<FabricDeleteResult>
    /**
     * Read a semantic model's schema (tables/columns/measures/relationships) for
     * the Model tab's diagram. Queried live from Fabric via DAX `INFO.VIEW.*`
     * using the Azure CLI Power BI token; never throws — reports
     * `needsAz`/`needsLogin`/`error` for the UI to render.
     */
    semanticModelSchema: (workspaceId: string, itemId: string) => Promise<SemanticSchemaResult>
    /**
     * List the semantic-model connections declared in the project's `fabric.yaml`
     * active profile — surfaced in the Share dialog so the user can see which
     * models will also be shared. Never throws (empty list when there are none).
     */
    projectSemanticModels: (projectId: string) => Promise<SemanticModelRef[]>
    /**
     * Share a deployment's app with tenant users/groups (by email): grant each
     * Contributor on the app's hosting workspace, and Build on every semantic
     * model the app uses that lives in a different workspace. Never throws —
     * reports per-recipient results plus `needsLogin`/`needsAz`/`error`.
     */
    shareApp: (
      projectId: string,
      workspaceId: string,
      recipients: string[]
    ) => Promise<FabricShareResult>
    /**
     * Search the directory (Microsoft Graph via the Azure CLI) for people
     * matching a name/email fragment — powers the Share dialog's autocomplete.
     * Never throws; reports `needsAz` when the Azure CLI isn't signed in.
     */
    directorySearch: (query: string) => Promise<FabricDirectoryResult>
    /**
     * List the semantic models (datasets) in a Fabric workspace — the data behind
     * the "connect a model from your workspace" picker. Never throws; reports
     * `needsLogin` when the Fabric session has lapsed.
     */
    listWorkspaceModels: (workspaceId: string) => Promise<WorkspaceModelsResult>
    /**
     * List the items in a Fabric workspace that an app can add from Add data and
     * AI: what a Rayfin connector reads (semantic models, warehouses, SQL
     * databases, lakehouses) and data agents. Any workspace the user can open.
     * Never throws; reports `needsLogin` when the Fabric session has lapsed.
     */
    listWorkspaceData: (workspaceId: string) => Promise<WorkspaceDataResult>
    /**
     * Before the active project's first deploy into a workspace, look for a
     * same-named app there that the deploy would replace. Never throws.
     */
    checkDeployTarget: (workspaceId: string) => Promise<DeployTargetCheck>
  }

  /**
   * The Microsoft Foundry models the Azure CLI's account can reach, for Add data
   * and AI. Tokens and keys stay in Fabricator's core; nothing here returns one.
   * Never throws.
   */
  foundry: {
    /** The Foundry resources the account can see, yours first. Cached for a few minutes unless `refresh`. */
    resources: (refresh?: boolean) => Promise<FoundryResourcesResult>
    /** A resource's model deployments. Cached for a few minutes unless `refresh`. */
    deployments: (resourceId: string, refresh?: boolean) => Promise<FoundryDeploymentsResult>
    /** Whether the account can call the resource's models, give itself the role to, or use its key. */
    access: (resourceId: string) => Promise<FoundryAccess>
    /** Give the account the role that calls the resource's models (ask the user first). */
    grant: (resourceId: string) => Promise<FoundryGrantResult>
    /** Send a test prompt to a model. */
    tryModel: (request: FoundryTryRequest) => Promise<FoundryTryResult>
    /**
     * Store the resource's key as the app's secret `FOUNDRY_<NAME>_KEY`: declared
     * in `rayfin.yml`, its value on this computer, and on the published app when
     * there is one.
     */
    useKey: (projectId: string, resourceId: string) => Promise<FoundryKeyResult>
    /** Set the published value of a secret made by `useKey`, from the resource's key. */
    publishKey: (projectId: string, secret: string) => Promise<SecretActionResult>
  }

  /**
   * The app gallery (experimental): every Rayfin app the Azure CLI's account
   * can open in Fabric, including apps that aren't on this computer.
   */
  gallery: {
    /** Every app, A to Z. `refresh` signs in to Azure afresh and drops cached statuses. Never throws. */
    list: (refresh?: boolean) => Promise<GalleryResult>
    /** Each app's address and last publish, in the order asked (up to 50 at a time). Never throws. */
    status: (apps: Array<{ workspaceId: string; id: string }>) => Promise<GalleryStatus[]>
    /**
     * Have Copilot write a one-line description of a project's published app,
     * and save it in Fabric. An app that has one keeps it unless `replace`.
     * Never throws.
     */
    describe: (projectId: string, replace?: boolean) => Promise<GalleryDescribeResult>
    /**
     * Quick look: an app's live page (an `https` address) in a native webview of
     * its own over `bounds`, which paints above all HTML. Kept placed with
     * `setBounds`; `close` takes it away.
     */
    quickLook: {
      show: (url: string, bounds: PreviewBounds) => Promise<void>
      setBounds: (bounds: PreviewBounds) => Promise<void>
      close: () => Promise<void>
    }
  }

  /**
   * Ask your apps (experimental). Every call refuses while
   * {@link ExperimentFlags.askApps} is off, except `listIndex`, which is empty.
   */
  ask: {
    /** Every app Ask knows. Never throws. */
    listIndex: () => Promise<AskIndexStatus>
    /** Keep what was read from a project's files; Copilot summarizes it again when it changed. */
    putIndex: (projectId: string, facts: AskAppFacts) => Promise<AskApp>
    /** Ask a question; `ask:event`s stream the answer, keyed by `askId`. */
    ask: (request: AskRequest) => Promise<AskAnswer>
    /** Stop the answer arriving. Resolves true when one was. */
    cancel: () => Promise<boolean>
    /** Answer a call waiting for approval. Resolves false when nothing waits for it. */
    approve: (approvalId: string, approved: boolean) => Promise<boolean>
    /** The conversation, as saved, until New conversation. */
    loadHistory: () => Promise<unknown | null>
    saveHistory: (data: unknown) => Promise<void>
    /**
     * Forget the conversation, and delete the files it showed and the files
     * attached to it, except `keep`: those attached to the next question.
     */
    clearHistory: (keep?: string[]) => Promise<void>
    /**
     * Open a file an answer shows (its `url`) in the app it opens with, or show
     * it in its folder (`reveal`). A web file opens in the browser.
     */
    openMedia: (url: string, reveal: boolean) => Promise<void>
    /** Pick files to attach to a question: their paths. */
    pickFiles: () => Promise<string[]>
    /** Attach the files at `paths` (picked or dropped): Ask keeps copies of them. */
    addFiles: (paths: string[]) => Promise<AskFilesAdded>
    /** Attach a pasted file: its bytes as base64, or a data URL. */
    addFileBytes: (name: string, data: string) => Promise<AskFile>
    /** Keep what the renderer read of attached file `id`. */
    prepareFile: (id: string, prepared: AskPrepared) => Promise<AskFile>
    /** Delete attached files taken off a question before it was asked. */
    removeFiles: (ids: string[]) => Promise<void>
    /** The index changed. */
    onIndex: (cb: (status: AskIndexStatus) => void) => () => void
    onEvent: (cb: (envelope: AskEventEnvelope) => void) => () => void
  }

  projects: {
    /** Current projects state (workspace root, list, active id). */
    state: () => Promise<ProjectsState>
    /** Fetch a community template gallery (defaults to microsoft/awesome-rayfin). */
    communityTemplates: (repoUrl?: string) => Promise<CommunityGalleryResult>
    /**
     * The lines of Rayfin releases a new project can start on, newest first,
     * such as `['2.0', '1.36']`. The first is the one it starts on unless
     * `CreateProjectInput.rayfinLine` picks another.
     */
    rayfinLines: () => Promise<string[]>
    /**
     * Whether a new project's name is free: in the projects folder (or the
     * folder chosen instead, `location`), or in a team workspace (its apps and
     * its published-apps Fabric workspace).
     */
    checkName: (
      name: string,
      teamWorkspaceId?: string,
      location?: string
    ) => Promise<ProjectNameCheck>
    /** Native folder picker; returns the chosen path or null if cancelled. */
    pickFolder: () => Promise<string | null>
    /** Whether a folder can take a new project; blank is the projects folder. */
    checkLocation: (path: string) => Promise<ProjectLocationCheck>
    /** Create a missing folder for a new project to go in. */
    createLocation: (path: string) => Promise<ProjectLocationCheck>
    /** Native folder picker for the workspace root; persists and returns state. */
    pickWorkspaceRoot: () => Promise<ProjectsState>
    setWorkspaceRoot: (path: string) => Promise<ProjectsState>
    /** Scaffold a new project (streams output on the 'create:project' channel). */
    create: (input: CreateProjectInput) => Promise<ProjectActionResult>
    /** Open a folder's only Rayfin app or return the apps to choose from. */
    open: (path: string) => Promise<OpenFolderResult>
    /** One app opens; multiple go into recent projects without changing the active project. */
    selectApps: (id: string, paths: string[]) => Promise<ProjectActionResult | { added: number }>
    /** Install missing dependencies so this project's pinned Rayfin CLI is ready. */
    ensureDependencies: (id: string) => Promise<ProjectActionResult>
    setActive: (id: string | null) => Promise<ProjectsState>
    /** Pin a project to the top of Home's recent projects, or unpin it. */
    setPinned: (id: string, pinned: boolean) => Promise<ProjectsState>
    /** Open a project's folder in the file manager. Rejects when it's gone. */
    reveal: (id: string) => Promise<void>
    /**
     * Keep a project's thumbnail, a WebP `data:` URL drawn from its preview.
     * Resolves to when it was saved (the project's new `thumbnailAt`).
     */
    saveThumbnail: (id: string, image: string) => Promise<string>
    /** The projects' thumbnails as `data:` URLs, by id; ones without a thumbnail are left out. */
    thumbnails: (ids: string[]) => Promise<Record<string, string>>
    /** Rename a project (updates the display name and rayfin/rayfin.yml `name`). */
    rename: (id: string, name: string) => Promise<ProjectActionResult>
    /**
     * Point a recent project at a different folder. The folder must contain
     * `rayfin/rayfin.yml`, and it must not already be another recent project.
     * The project's id stays; only the stored path changes. Files are not moved.
     */
    relocate: (id: string, path: string) => Promise<ProjectActionResult>
    /** Set (or clear, when empty) the Fabric workspace a project deploys to. */
    setWorkspace: (
      id: string,
      workspace?: string,
      workspaceName?: string
    ) => Promise<ProjectActionResult>
    /**
     * Persist the preview pane's view selection (direct app URL vs. the app
     * embedded in the Fabric portal shell). Stored on the project so the
     * Fabricator agent's screenshot/navigate tools honour the same view.
     */
    setPreviewMode: (id: string, mode: PreviewMode) => Promise<ProjectActionResult>
    /**
     * Remove a project. By default it is only forgotten (files left on disk);
     * pass `deleteFiles: true` to also move the project folder to the OS trash.
     */
    remove: (id: string, deleteFiles?: boolean) => Promise<ProjectsState>
    /** What exporting the project would put in its file. Rejects for a team or missing project. */
    exportPreview: (id: string) => Promise<ExportPreview>
    /**
     * Ask where to save the project's `.fabricator` file, then write it (progress
     * on `onZipProgress`). Never rejects: a failure is in `error`.
     */
    exportProject: (id: string, options: ExportOptions) => Promise<ExportResult>
    /**
     * Ask where to save the project as an app (`.rayfin`), then write it with
     * `icons`, the app's icon drawn at each size (progress on `onZipProgress`).
     * Never rejects: a failure is in `error`.
     */
    exportApp: (id: string, icons: AppIconImage[]) => Promise<ExportResult>
    /** Stop exporting the project; `exportProject` then resolves as cancelled. */
    stopExport: (id: string) => Promise<void>
    /** Show a saved export in the file manager. */
    revealExport: (path: string) => Promise<void>
    /** Pick a `.fabricator` file, or a .zip of a Rayfin project, to import; null when cancelled. */
    pickImport: () => Promise<string | null>
    /** What importing the file would bring in. Rejects when it isn't a Rayfin project. */
    inspectImport: (path: string) => Promise<ImportPreview>
    /**
     * Unpack the file into a new folder in the projects folder and make it the
     * active project (progress on `onZipProgress`). Never rejects.
     */
    importProject: (path: string) => Promise<ImportResult>
    /** The `.fabricator` files the system asked Fabricator to open. Each is returned once. */
    openedExports: () => Promise<string[]>
    /** A `.fabricator` file was opened with Fabricator: read it with `openedExports`. */
    onExportOpened: (cb: () => void) => () => void
    onZipProgress: (cb: (event: ZipProgressEvent) => void) => () => void
    git: {
      /** Snapshot of the project's git working tree (branch + change count). */
      status: (id: string) => Promise<GitStatus>
      /** Stage everything and commit; resolves with the post-commit status. */
      commit: (id: string, message: string) => Promise<GitCommitResult>
      /**
       * Have Copilot, on its Auto model, write a one-line message for what
       * committing everything would take. Lockfiles, `.env` files and the local
       * backend's state are left out of what it sees.
       */
      message: (id: string) => Promise<GitMessageResult>
      /**
       * Before a chat turn: the app as the turn starts from it, unsaved changes
       * and all, for undoing the turn later. Saves nothing. Null for a team app,
       * and when git can't say.
       */
      beforeTurn: (id: string) => Promise<AppSnapshot | null>
      /**
       * After a chat turn that changed a personal app: save its changes as a
       * version named after what the user asked (`request`, trimmed to a
       * commit subject), never the local backend's `.rayfin-local`. What wasn't
       * saved when the turn started (`start`, from `beforeTurn`) becomes a
       * version of its own first. Does nothing for team apps.
       */
      saveTurn: (id: string, request: string, start?: AppSnapshot) => Promise<SavedTurn>
      /**
       * After such a turn that was stopped or failed: the commit with the app's
       * files as it left them, for undoing it later. Saves nothing. Null when it
       * can't be undone.
       */
      stoppedTurn: (id: string, start: AppSnapshot) => Promise<string | null>
      /**
       * Undo the latest chat turn: the app's files go back to how they were
       * before it, as a new version. Once `undone`, bring its changes back the
       * same way. Does nothing when the app changed since (`changedSince`).
       * `request` names the versions, as for `saveTurn`.
       */
      undoTurn: (id: string, turn: TurnFiles, request: string) => Promise<UndoneTurn>
      /** The current version, without loading the commit history. */
      head: (id: string) => Promise<string | null>
      /** Blueprint inputs at one commit, or null for a missing/incomplete snapshot. */
      blueprint: (id: string, commit: string) => Promise<Record<string, string> | null>
      /** The project's commit timeline + uncommitted-change count (History view). */
      log: (id: string) => Promise<GitHistory>
      /**
       * Files changed by a commit (`ref` = SHA) or the working tree
       * (`ref` = GIT_WORKING_REF), with per-file status + line counts.
       */
      changes: (id: string, ref: string) => Promise<GitChange[]>
      /** Before/after content for one changed file (drives the diff view). */
      fileDiff: (id: string, ref: string, path: string, oldPath?: string) => Promise<GitFileDiff>
      /**
       * Files changed between two commits (`base`..`target`) — powers the
       * History "Compare" mode, where the user picks any two snapshots.
       */
      compareChanges: (id: string, base: string, target: string) => Promise<GitChange[]>
      /** Before (`base`) / after (`target`) content for one file across a range. */
      compareFileDiff: (
        id: string,
        base: string,
        target: string,
        path: string,
        oldPath?: string
      ) => Promise<GitFileDiff>
      /** Every commit that touched one file (newest first), following renames. */
      fileLog: (id: string, path: string) => Promise<GitCommitSummary[]>
      /**
       * Restore the project to the snapshot at `ref` (a commit SHA) by recording
       * it as a new commit on top of the current history (nothing is lost). The
       * caller then redeploys to publish the restored version.
       */
      revert: (id: string, ref: string) => Promise<RevertResult>
      /**
       * Sync state vs the remote: runs `git fetch` first, so it reflects new
       * remote commits. Drives the header pill's pull/push affordances.
       */
      remoteStatus: (id: string) => Promise<GitRemoteStatus>
      /**
       * Same shape as `remoteStatus` but WITHOUT fetching — an instant read of the
       * already-known divergence. Used by the deploy "unpulled changes" guard.
       */
      divergence: (id: string) => Promise<GitRemoteStatus>
      /** Get the latest remote changes (fast-forward, else rebase local on top). */
      pull: (id: string) => Promise<GitSyncResult>
      /** Push local commits to the remote (only when an upstream exists). */
      push: (id: string) => Promise<GitSyncResult>
      /** The branches to switch to: local ones, then remote ones without a local branch. */
      branches: (id: string) => Promise<GitBranches>
      /**
       * Switch to a branch from `branches`, saving uncommitted changes on the
       * current branch first. A remote branch gets a local branch that follows it.
       */
      switchBranch: (id: string, branch: string) => Promise<GitSyncResult>
      /**
       * After a pull whose changes overlapped yours: merge the latest changes,
       * leaving their conflicts (`status.conflicts`) for Copilot or you.
       */
      mergeLatest: (id: string) => Promise<GitSyncResult>
      /** Commit a merge whose conflicts are all resolved. */
      finishMerge: (id: string) => Promise<GitSyncResult>
      /** Cancel a merge, back to how things were before it. */
      abortMerge: (id: string) => Promise<GitSyncResult>
    }
    files: {
      /** The project's pruned, sorted file tree (read-only browsing). */
      tree: (id: string) => Promise<FileNode[]>
      /** Read one project file's text (size-capped, traversal-guarded). */
      read: (id: string, path: string) => Promise<FileContent>
      /**
       * List one folder for an `@` reference in chat: relative to the project,
       * from the home folder after `~`, or absolute. Names only.
       */
      listDir: (id: string, path: string) => Promise<DirListing>
    }
  }

  rayfin: {
    /** The project's local Rayfin CLI + SDK versions, with upgrade availability. */
    versions: (id: string) => Promise<RayfinVersionInfo>
    /** The newest Rayfin releases (cached; empty when npm is unreachable). */
    latest: () => Promise<RayfinLatest>
  }

  skills: {
    /** The project's skill catalog, each flagged active/inactive. */
    list: (id: string) => Promise<SkillInfo[]>
    /** Turn a skill on/off; updates instructions + commits. Base can't be removed. */
    set: (id: string, skillId: string, active: boolean) => Promise<SkillActionResult>
    /** Read the raw SKILL.md behind a skill (on-disk file, or a catalog sample). */
    source: (id: string, skillId: string) => Promise<SkillSource>
  }

  /**
   * Your reusable custom-skill **library** (stored under the app data dir). Adding
   * or uploading a skill installs it into the given project's `.agents/skills/`;
   * pass `toLibrary: true` to also save it to the library for reuse in other apps.
   */
  customSkills: {
    /** The current custom-skill library. */
    list: () => Promise<CustomSkillInfo[]>
    /** Read the raw SKILL.md of a library skill, for the authoring/preview editor. */
    source: (id: string) => Promise<SkillSource>
    /**
     * Create a skill in `projectId` (with `id` unset), or edit an existing library
     * skill in place (with `id` set). `toLibrary` also saves a new skill to the library.
     */
    save: (
      input: CustomSkillSaveInput,
      projectId: string,
      toLibrary: boolean
    ) => Promise<CustomSkillActionResult>
    /** Pick a skill folder and return a read-only preview (no install yet). */
    pickFolderPreview: () => Promise<CustomSkillPreview>
    /** Pick a SKILL.md or `.zip` bundle and return a read-only preview (no install yet). */
    pickFilePreview: () => Promise<CustomSkillPreview>
    /** Confirm a previewed upload: install the skill at `sourcePath` into the app. */
    addFromPath: (
      projectId: string,
      sourcePath: string,
      toLibrary: boolean
    ) => Promise<CustomSkillActionResult>
    /** Save a skill that's only in this app into the reusable library. */
    promote: (projectId: string, id: string) => Promise<CustomSkillActionResult>
    /** Remove a skill from the library (installed app copies are kept). */
    remove: (id: string) => Promise<CustomSkillActionResult>
  }

  /**
   * Function secrets on the project's published app, through its Rayfin CLI
   * (`rayfin secret`). Values are write-only: they go to the CLI and are never
   * returned, stored or logged by Fabricator. Values on this computer are
   * `local`'s (`secrets`, `setSecret`, `deleteSecret`).
   */
  secrets: {
    /** Every secret's name, description and when its value last changed. */
    list: (projectId: string) => Promise<SecretsState>
    /**
     * Add a secret or replace its value. A new name is recorded in `rayfin.yml`
     * (with `description`) and the change is committed.
     */
    set: (projectId: string, name: string, value: string, description?: string) => Promise<SecretActionResult>
    /** Delete a secret from the published app and `rayfin.yml`. */
    remove: (projectId: string, name: string) => Promise<SecretActionResult>
    /**
     * Add a secret to `rayfin.yml` (with `description`) and commit it, with no
     * value and no published app needed. Its value on this computer is
     * `local.setSecret`'s; a name that's already declared stays as it is.
     */
    declare: (projectId: string, name: string, description?: string) => Promise<SecretActionResult>
  }

  /**
   * Advisor: instant quick checks (run in the renderer over a project snapshot)
   * plus a read-only Copilot deep review on a throwaway session.
   */
  /**
   * The Help assistant: a read-only agent that debugs the user's problem from
   * the error journal, the published docs, and a pinned copy of Fabricator's
   * own source. It can't change anything.
   */
  help: {
    /** What grounding is cached right now, for the overlay's status line. */
    grounding: () => Promise<HelpGrounding>
    /**
     * Download or refresh the source checkout, the docs mirror and the release
     * notes. Resolves the resulting status; a failure leaves the assistant
     * working with less, so it is reported through the status rather than thrown.
     */
    prepare: (force?: boolean) => Promise<HelpGrounding>
    /**
     * Ask one question. Streams `help:event` deltas, work-log activity, offered
     * actions and citations keyed by `askId`, and resolves the finished answer.
     */
    ask: (request: HelpAskRequest) => Promise<HelpAnswer>
    /** Stop the in-flight answer. Resolves true if one was running. */
    cancel: () => Promise<boolean>
    /**
     * Let the user point the assistant at files or a folder. Whatever is picked
     * becomes a readable root for the next question; nothing else is reachable.
     */
    pickPaths: (directory: boolean, title?: string) => Promise<string[]>
    /**
     * The saved conversation, when one is still fresh enough to resume.
     * Resolves null when there is none, it has gone stale, or it is unreadable.
     */
    loadHistory: () => Promise<HelpSavedSession | null>
    /** Persist the conversation so it survives closing Help and restarting. */
    saveHistory: (data: unknown) => Promise<void>
    /** Forget the saved conversation, for "New conversation". */
    clearHistory: () => Promise<void>
    /** Subscribe to streamed Help events. */
    onEvent: (cb: (envelope: HelpEventEnvelope) => void) => () => void
  }

  advisor: {
    /**
     * Gather everything the quick checks read in one round-trip: the file list
     * (with git-ignored flags), capped contents of the relevant files, and the
     * installed `@microsoft/rayfin-*` package versions.
     */
    collect: (projectId: string) => Promise<AdvisorProjectSnapshot>
    /**
     * Run the Copilot deep review and resolve the saved snapshot. Streams
     * `advisor:event` activity, findings, and rule outcomes as it works. Uses an
     * ephemeral, read-only session so the review never lands in the Build chat.
     * A completed review is persisted and can be reloaded with {@link load}.
     */
    run: (projectId: string, request: AdvisorRunRequest) => Promise<AdvisorSnapshot>
    /** Cancel the in-flight review for a project. Resolves true if one was running. */
    cancel: (projectId: string) => Promise<boolean>
    /**
     * Load the last saved deep review (with `stale` recomputed against the
     * current code) and the renderer-owned lifecycle state, either of which may
     * be null.
     */
    load: (projectId: string) => Promise<AdvisorLoadResult>
    /** Persist the renderer-owned lifecycle state (dismissals, hand-offs, baseline). */
    saveState: (projectId: string, state: AdvisorUiState) => Promise<void>
    /**
     * Explain a single finding inline. Runs a throwaway, read-only Copilot session
     * (so the answer never lands in the Build chat), streaming `advisor:event`
     * `explainDelta` chunks routed by `explainId`, and resolving with the full
     * Markdown answer. Rejects (and emits `explainDone` with ok=false) on failure.
     */
    explain: (
      projectId: string,
      explainId: string,
      finding: AdvisorFinding,
      choice?: AdvisorModelChoice
    ) => Promise<string>
    /** Cancel the in-flight inline explanation for a project. Resolves true if one was running. */
    explainCancel: (projectId: string) => Promise<boolean>
    /**
     * Re-check deep-review findings after a fix, on a short read-only session.
     * Streams a `verdict` per finding (routed by `verifyId`) and resolves with all
     * verdicts; rejects (and emits `verifyDone` with ok=false) on failure.
     */
    verify: (
      projectId: string,
      verifyId: string,
      findings: AdvisorFinding[],
      choice?: AdvisorModelChoice
    ) => Promise<AdvisorVerdict[]>
    /** Cancel the in-flight verification for a project. Resolves true if one was running. */
    verifyCancel: (projectId: string) => Promise<boolean>
    /** Subscribe to streamed advisor events. Returns an unsubscribe function. */
    onEvent: (cb: (envelope: AdvisorEventEnvelope) => void) => () => void
  }

  chat: {
    /**
     * Send a message to the Copilot agent scoped to the project. Streams
     * `chat:event` envelopes (subscribe via onChatEvent) and resolves with the
     * final turn result. `turnId` correlates the streamed events. `attachments`
     * are absolute file paths (e.g. region screenshots) passed to copilot as
     * `--attachment` and cleaned up after the turn.
     */
    send: (
      projectId: string,
      turnId: string,
      text: string,
      attachments?: string[],
      mode?: ChatMode
    ) => Promise<ChatTurnResult>
    /**
     * Interject a message into the turn already running for a project —
     * conversation steering. When a turn is in flight the message interrupts the
     * current step immediately (or, if a Plan card is open, becomes plan-revision
     * feedback) and resolves with `{ steered: true }`. When nothing is running it
     * resolves with `{ steered: false }`, so the caller sends it as a new turn.
     */
    steer: (projectId: string, text: string, attachments?: string[]) => Promise<SteerResult>
    /** Cancel the in-flight turn for a project. */
    cancel: (projectId: string) => Promise<void>
    /** Start a fresh conversation. True if the app's code differs from its first version. */
    reset: (projectId: string) => Promise<boolean>
    /**
     * Answer a Plan-mode approval prompt (`plan-proposed`). `action` is one of
     * 'interactive' | 'autopilot' | 'autopilot_fleet' | 'exit_only' to approve and
     * continue with that route, or 'keep_planning' to send the agent back to revise
     * the plan (optionally with `feedback`).
     */
    resolvePlan: (
      projectId: string,
      requestId: string,
      action: string,
      planContent: string,
      feedback?: string
    ) => Promise<void>
    /** Answer a structured clarification raised by the Plan-mode `ask_user` tool. */
    resolveQuestion: (requestId: string, answer: string, wasFreeform: boolean) => Promise<void>
    /**
     * Answer a supporting items review card: approve it, with the workspace
     * picked on it when it asks for one, or turn it down. Approving with
     * `allowAll` also lets the chat change supporting items without asking for
     * the rest of the session.
     */
    resolveSupportingReview: (
      projectId: string,
      requestId: string,
      approve: boolean,
      workspace?: SupportingWorkspace,
      allowAll?: boolean
    ) => Promise<void>
    /**
     * Whether a project's chat changes supporting items in Fabric without
     * asking, for the rest of the session: until a new chat, or Fabricator closes.
     */
    supportingAllowed: (projectId: string) => Promise<boolean>
    /**
     * Let a project's chat change supporting items in Fabric without asking,
     * for the rest of the session, or have it ask before each change again.
     * Resolves to whether it's allowed now.
     */
    allowSupporting: (projectId: string, allowed: boolean) => Promise<boolean>
    /** Export a plan to a user-selected Markdown file. Null means the dialog was cancelled. */
    exportPlan: (suggestedName: string, content: string) => Promise<string | null>
    /** Load the persisted conversation history for a project. */
    history: (projectId: string) => Promise<ChatMessage[]>
    /** Persist the conversation history for a project (empty array clears it). */
    saveHistory: (projectId: string, messages: ChatMessage[]) => Promise<void>
    /** Set the model, reasoning effort and tiers used for this project's chat. */
    setOptions: (projectId: string, options: ChatOptions) => Promise<void>
    /**
     * Turn a plugin on or off in this project's chat, from its next message.
     * Resolves to the plugins now on there.
     */
    setPlugin: (projectId: string, plugin: ChatPluginId, on: boolean) => Promise<string[]>
    /** List the Copilot models available to the signed-in user (for the picker). */
    listModels: () => Promise<CopilotModel[]>
    /**
     * What Auto can optimize for on the signed-in account (Efficiency, Balance,
     * Intelligence…), or null when Copilot offers no choice.
     */
    autoTiers: () => Promise<AutoTiers | null>
    /**
     * What a project's chat has used: AI credits or premium requests on
     * Copilot's models, and tokens by model, including models on your own keys.
     * Null before the chat has a Copilot session.
     */
    usage: (projectId: string) => Promise<ChatUsage | null>
    /** The signed-in account's Copilot allowance, read fresh, or null when it has none. */
    quota: () => Promise<CopilotQuota | null>
    /**
     * Only on an explicit Generate ideas click after New chat on a changed app.
     * A cache miss uses Copilot. Never call this on mount or chat reset.
     */
    suggest: (projectId: string) => Promise<SuggestionSet>
    /** Cancel an in-flight suggestion generation (e.g. the user started typing). */
    cancelSuggest: (projectId: string) => Promise<boolean>
    /**
     * Let the user pick files and folders on this computer, in one system
     * dialog, to add to a message. Empty when the dialog is closed.
     */
    pickPaths: () => Promise<string[]>
    /**
     * Which of `paths`, dropped on the composer or picked on this computer, are
     * folders. Paths that don't exist are left out.
     */
    inspectPaths: (paths: string[]) => Promise<ChatPathInfo[]>
  }

  /** An app's supporting items, for Blueprint. */
  supportingItems: {
    /** What the app's `supporting-items/` defines, and where each item stands. */
    list: (projectId: string) => Promise<SupportingItemsView>
    /**
     * The shared workspaces the app's Fabric account can create items in, for a
     * review card's picker: the ones the user's apps are published to first.
     */
    workspaces: (projectId: string) => Promise<SupportingWorkspaceChoices>
    /** The capacities the app's Fabric account can create a workspace on, the usable ones first. */
    capacities: (projectId: string) => Promise<SupportingCapacity[]>
    /** Create a workspace on a capacity as the app's Fabric account, for a review card to put the items in. */
    createWorkspace: (
      projectId: string,
      name: string,
      capacityId: string
    ) => Promise<SupportingWorkspace>
    /** The model an item's folder defines, for the semantic model diagram, without Fabric. */
    schema: (projectId: string, folder: string) => Promise<SemanticSchemaResult>
    /** What Fabric says about the items the app created. */
    fabric: (projectId: string) => Promise<SupportingFabricState[]>
    /** Delete an item the app created from Fabric, and with `removeFolder`, move its folder to the trash. */
    remove: (projectId: string, key: string, removeFolder: boolean) => Promise<SupportingItemsView>
    /** Delete every item the app created from Fabric, as its project is removed. */
    removeAll: (projectId: string) => Promise<SupportingDeleteAll>
  }

  screenshot: {
    /** Persist a captured PNG (data URL) to a temp file; returns its path. */
    save: (dataUrl: string) => Promise<string>
    /**
     * Read an image file on this computer (PNG, JPEG, GIF, WebP or BMP, at
     * most 20 MB) as a data URL, to attach it like a pasted one.
     */
    read: (path: string) => Promise<string>
    /** Delete temp screenshot files (best-effort; only within Studio's temp dir). */
    cleanup: (paths: string[]) => Promise<void>
  }

  deploy: {
    /**
     * Run a full `rayfin up` for the project (streams progress on the
     * 'deploy:run' channel) and resolve the live URL. Studio owns deploys.
     * `workspace` optionally targets a Fabric workspace by display name (first
     * deploy); subsequent deploys reuse the recorded active deployment.
     * `itemName` publishes into the existing Rayfin app of that name there
     * (see {@link DeployTargetCheck.apps}) instead of a new one.
     */
    run: (projectId: string, workspace?: string, itemName?: string) => Promise<DeployResult>
    /** Read the persisted deployment status (`rayfin up status --json`). */
    status: (projectId: string) => Promise<DeployStatus>
    /**
     * True for uncommitted edits or content changes since the last deployed commit.
     * An unknown deployment baseline also needs a deploy; Git failures reject.
     */
    hasChanges: (projectId: string) => Promise<boolean>
    /**
     * What the next deploy would ship: whether anything differs from the deployed
     * version and, when that version is known, how many files. Read-only.
     */
    pending: (projectId: string) => Promise<PendingChanges>
    /** List the Fabric deployments recorded for this project (its `rayfin/.deployments.json`, as `rayfin up list` reports it). */
    list: (projectId: string) => Promise<FabricDeployment[]>
    /**
     * Switch the active Fabric deployment (`rayfin up switch`). `workspace` is a
     * recorded workspace name; pass `byId` to switch by workspace GUID instead.
     */
    switch: (projectId: string, workspace: string, byId?: boolean) => Promise<DeployResult>
    /**
     * Delete one of the project's published apps: the app in Fabric, with its
     * data, and its record. When the project published to it, the most recently
     * published of the others takes over. `workspace` is the deployment's
     * workspace GUID (or its recorded workspace name).
     */
    remove: (projectId: string, workspace: string) => Promise<DeployRemoveResult>
    /**
     * Set (or clear, when empty) the friendly name for one of the project's
     * deployments. `workspaceKey` is the deployment's workspace GUID (or its
     * slugified workspace name when no GUID is known).
     */
    setName: (projectId: string, workspaceKey: string, name: string) => Promise<ProjectsState>
    /**
     * Reconcile the recorded deployment with on-disk reality
     * (`rayfin/.deployments.json`) and return the updated projects state. Called
     * on open/select so an already-deployed app reflects its deployment without a
     * redeploy. Best-effort: leaves state untouched on a failed/offline query.
     */
    reconcile: (projectId: string) => Promise<ProjectsState>
  }

  /**
   * Automatic live local preview for projects with locally installed Vite.
   * Runs the project's Vite dev server directly (no `rayfin up`) so edits show
   * live at `localhost` during an agent turn; stopped at turn end. It serves on a
   * port listed in rayfin.yml's `allowedRedirectUris` so sign-in works. Output
   * streams on the `dev:run` channel (see {@link onProcLog}).
   */
  dev: {
    /**
     * Where the preview would start: a free, sign-in-ready port, or the
     * conflict to put to the user. Probes only; starts nothing.
     */
    plan: (projectId: string) => Promise<DevPortPlan>
    /**
     * Start (or reuse) the project's Vite dev server, on `port` when given (it
     * must be free and registered) or the first free registered port. Resolves
     * once Vite is serving with its `localhost` URL, or with `unsupported` /
     * `port-busy` / `error`. The process keeps running until {@link stop}.
     */
    start: (projectId: string, port?: number) => Promise<DevServerResult>
    /** Stop the project's dev server (no-op when none is running). */
    stop: (projectId: string) => Promise<void>
    /** True when the project has a locally installed Vite. */
    supported: (projectId: string) => Promise<boolean>
    /**
     * Stop the process the user chose to stop on `port`, only while `pid` still
     * owns it. Rejects with a readable reason otherwise.
     */
    freePort: (port: number, pid: number) => Promise<void>
    /**
     * Add `http://localhost:{port}` to rayfin.yml's allowed redirect URIs and,
     * when the app is deployed, push the settings to Fabric without rebuilding
     * the app. A failed push undoes the rayfin.yml edit. Streams on `dev:register`.
     */
    registerPort: (projectId: string, port: number) => Promise<DeployResult>
    /**
     * A local preview's server changed on its own: `running` (it stopped
     * answering and was started again; the preview reloads) or `stopped` (it
     * couldn't be, with why). Returns the unsubscribe function.
     */
    onState: (callback: (event: DevStateEvent) => void) => () => void
  }

  /**
   * Touch Up: the source hints sent with picked elements. Picking itself
   * runs in the preview ({@link RayfinStudioApi.preview}'s `pick`).
   */
  pick: {
    /** Find the likely source lines behind picked elements (heuristic hints). */
    locate: (projectId: string, targets: PickLocateTarget[]) => Promise<PickLocateResult>
  }

  /** App-wide settings (theme, telemetry opt-in). */
  settings: {
    get: () => Promise<AppSettings>
    set: (patch: Partial<AppSettings>) => Promise<AppSettings>
    /**
     * The language the computer's language settings ask for, of the ones
     * Fabricator comes in: what the 'system' language preference shows.
     * English when it comes in none of them.
     */
    systemLanguage: () => Promise<Language>
  }

  /**
   * Your own API keys: Accounts → Model providers. A key only ever
   * goes to the backend, to be checked and kept in the OS credential store;
   * nothing returns one.
   */
  byok: {
    status: () => Promise<ByokStatus>
    /** Check a key with the provider, then save it and the models it can use. */
    setKey: (provider: string, key: string) => Promise<ByokProviderStatus>
    /**
     * Reach a server the user runs (Ollama, an OpenAI-compatible server) or an
     * LLM gateway at `url`, with `key` when it wants one (for a gateway, the
     * saved key when none is given) and, for a gateway, how to reach it, then
     * save it and the models it offers.
     */
    connect: (
      provider: string,
      url: string,
      key?: string,
      gateway?: ByokGatewayOptions
    ) => Promise<ByokProviderStatus>
    /** Check the saved key (or server) again and update its models. */
    refresh: (provider: string) => Promise<ByokProviderStatus>
    /** Delete the saved key (or forget the server) and the provider's models. */
    removeKey: (provider: string) => Promise<ByokProviderStatus>
    /** Choose which of a provider's models the model pickers show. */
    setModels: (provider: string, models: string[]) => Promise<ByokProviderStatus>
  }

  /**
   * MCP servers. The values of a server's environment variables and headers
   * only ever go to the backend, to be kept in the OS credential store; nothing
   * returns one.
   */
  mcp: {
    /** The servers you added. */
    list: () => Promise<McpServer[]>
    /** Add a server, or change one (with its id). Resolves to all of them. */
    save: (server: McpServerInput) => Promise<McpServer[]>
    /** Remove a server and turn it off in every chat. Resolves to the rest. */
    remove: (id: string) => Promise<McpServer[]>
    /** Start or connect to a saved server on its own, and list its tools. */
    check: (id: string) => Promise<McpCheckResult>
  }

  /**
   * Copilot writes each tool as an MCP server that Fabricator runs with Node.js.
   * Keys only ever go to the backend; a shared tool's file never holds one.
   */
  toolMaker: {
    /**
     * Have Copilot make a tool, reporting what it does through `onEvent`, and
     * add it to your MCP servers once it starts. `runId` cancels it.
     */
    make: (
      runId: string,
      input: ToolMakeInput,
      choice: AdvisorModelChoice,
      onEvent: (event: ToolMakerEvent) => void
    ) => Promise<ToolMadeResult>
    /** Have Copilot change a tool it made, as `request` asks. */
    change: (
      runId: string,
      id: string,
      request: string,
      choice: AdvisorModelChoice,
      onEvent: (event: ToolMakerEvent) => void
    ) => Promise<ToolMadeResult>
    /** Stop making, changing or trying a tool. */
    cancel: (runId: string) => Promise<boolean>
    /** A tool's code, with its code before the last change. */
    code: (id: string) => Promise<ToolCode>
    /** Undo the last change Copilot made to a tool; resolves to every MCP server. */
    undo: (id: string) => Promise<McpServer[]>
    /** Show a tool's code file, or the folder its tries run in, in the file manager. */
    reveal: (id: string, what: 'code' | 'try') => Promise<void>
    /** A tool's tools, with what each takes. */
    specs: (id: string) => Promise<MadeToolSpec[]>
    /** Call one of a tool's tools with its keys, in its try folder. */
    try: (
      runId: string,
      id: string,
      tool: string,
      args: Record<string, unknown>
    ) => Promise<ToolTryResult>
    /** Save a tool as a file to share; null when you close the dialog. */
    export: (id: string) => Promise<string | null>
    /** Pick a shared tool's file to review; null when you close the dialog. */
    pickImport: () => Promise<ToolImportPreview | null>
    /** Add a shared tool you reviewed, once it starts. */
    import: (input: ToolImportInput) => Promise<ToolMadeResult>
  }

  /**
   * Training data (the Collect training data experiment): Build chat turns
   * recorded as they finish, to export as a dataset that fine-tunes a smaller
   * model. Recordings stay on this computer until you export them.
   */
  training: {
    summary: () => Promise<TrainingSummary>
    /** The project's recorded turns: each turn id with its rating, '' for none. */
    ratings: (projectId: string) => Promise<Record<string, TrainingRating | ''>>
    /** Rate a recorded turn, or clear its rating. False when it wasn't recorded. */
    rate: (projectId: string, turnId: string, rating: TrainingRating | null) => Promise<boolean>
    /** Add the turns of your projects' earlier chats (progress on `onProgress`). */
    backfill: () => Promise<TrainingBackfillResult>
    cancelBackfill: () => Promise<void>
    onProgress: (cb: (progress: TrainingBackfillProgress) => void) => () => void
    /** Write a dataset into a new folder in `options.folder`, and reveal it (progress on `onExportProgress`). */
    export: (options: TrainingExportOptions) => Promise<TrainingExportResult>
    onExportProgress: (cb: (progress: TrainingExportProgress) => void) => () => void
    deleteAll: () => Promise<void>
    openFolder: () => Promise<void>
  }

  /**
   * Embedded preview pane, backed by a single native WebView2 child webview that
   * floats above the React layout. The renderer owns *where* it sits (it reports
   * the host element's bounds) and *when* it is visible (it must hide the webview
   * whenever something is painted over the host: other tabs, modals, the deploy
   * log). Navigation state is delivered out-of-band via {@link onNavState}.
   */
  preview: {
    /**
     * Show the preview at `url`, positioned over `bounds`. Creates the webview on
     * first call; afterwards navigates (when `url` changed) and repositions.
     */
    showUrl: (url: string, bounds: PreviewBounds) => Promise<void>
    /**
     * Load `url` without showing it, so the page has painted by the time
     * {@link showUrl} reveals it at the same size (a pure move). For a first load
     * that starts while something covers the preview, such as the launch screen.
     * Creates the webview when there is none; otherwise navigates it when `url`
     * changed. Navigation state arrives through {@link onNavState} as usual.
     */
    preload: (url: string, bounds: PreviewBounds) => Promise<void>
    /**
     * Navigate the preview to `url` and reposition to `bounds`, **without**
     * changing visibility. Used to load a switch/redeploy/Fabric-toggle target
     * while the surface is hidden behind a loading placeholder; the renderer
     * re-reveals it via {@link showUrl} once the new page finishes loading.
     */
    navigate: (url: string, bounds: PreviewBounds) => Promise<void>
    /** Reposition/resize the preview to track its host element. */
    setBounds: (bounds: PreviewBounds) => Promise<void>
    /** Hide the preview (call whenever the host is covered or unmounted). */
    hide: () => Promise<void>
    /** Suppress the preview for a transient HTML overlay (dropdown / menu /
     *  modal) without stopping it rendering, so the reveal on close is
     *  flash-free. Parks it off-screen at `bounds`' size so the reveal is a pure
     *  move. Use {@link hide} for durable hides (tab switch / unmount). */
    suppress: (bounds: PreviewBounds) => Promise<void>
    /** Reload the current page. */
    reload: () => Promise<void>
    /** Navigate back one entry in the preview's history. */
    back: () => Promise<void>
    /** Navigate forward one entry in the preview's history. */
    forward: () => Promise<void>
    /**
     * Capture the current preview content as a PNG `data:` URL (via WebView2's
     * `CapturePreview`). Lossless, for Touch Up to crop its picks and
     * screenshots out of. Rejects when no preview is open or capture fails.
     */
    capture: () => Promise<string>
    /**
     * An image URL of the preview's current frame, for the still painted in its
     * place while an HTML overlay covers it. Built for speed, since the overlay
     * waits on it: on Windows a JPEG served from the app's `preview-still` scheme
     * (allowed in index.html's CSP), so it never travels through IPC as base64;
     * elsewhere the same PNG `data:` URL as {@link capture}. Not for attachments.
     * Rejects when the preview isn't shown or the capture doesn't finish in time.
     */
    still: () => Promise<string>
    /** Subscribe to preview navigation state. Returns an unsubscribe function. */
    onNavState: (cb: (state: PreviewNavState) => void) => () => void
    /**
     * Subscribe to agent requests to surface the preview (the Fabricator
     * `fabricator_*` tools emit these so a deploy/validate turn can show the
     * running app). Returns an unsubscribe function.
     */
    onAgentPreview: (cb: (event: PreviewAgentEvent) => void) => () => void
    /**
     * Touch Up. The agent injected into every preview frame lets the user
     * point at elements in the app and hand them to chat. Works in both the
     * direct and Fabric-embedded views. The host only relays the JSON documents
     * described in `@shared/pick`.
     */
    pick: {
      /**
       * Arm Touch Up (its shortcut works in the page), switch picking on or
       * off, or with `armed` false put it back to sleep. `embedded` marks the
       * Fabric-embedded view, where the app is a cross-origin iframe; `appUrl`
       * (the direct app URL) supplies the origin the top-frame relay drives.
       * `options` hands the page the current picks and Fabricator's theme.
       */
      set: (
        armed: boolean,
        on: boolean,
        embedded?: boolean,
        appUrl?: string,
        options?: PickSetOptions
      ) => Promise<void>
      /** Read the agent's state, with the events after `since` on `page`. */
      poll: (page: string | null, since: number) => Promise<PickStatus | null>
      /** Send a command to the agent; results arrive via `poll().results`. */
      command: (command: PickCommand) => Promise<void>
    }
    /** Give the keyboard back to Fabricator's own window (from the preview). */
    releaseFocus: () => Promise<void>
    /**
     * Clear the `localStorage` and `sessionStorage` of the page the preview
     * shows, then reload it, so an app that signs itself in signs in again:
     * Preview as calls it after changing who the app signs in as on its local
     * backend. Only for a page served from this computer (`localhost` or a
     * loopback address): resolves `false`, changing nothing, while the preview
     * shows another site or nothing. Rejects when the page doesn't answer.
     */
    resetSiteData: () => Promise<boolean>
  }

  /** Subscribe to streamed process output. Returns an unsubscribe function. */
  onProcLog: (cb: (event: ProcLogEvent) => void) => () => void
  /** Subscribe to project-delete file-count progress. Returns an unsubscribe function. */
  onDeleteProgress: (cb: (event: DeleteProgressEvent) => void) => () => void
  /** Subscribe to streamed chat events. Returns an unsubscribe function. */
  onChatEvent: (cb: (envelope: ChatEventEnvelope) => void) => () => void
  /** Subscribe to streamed advisor events. Returns an unsubscribe function. */
  onAdvisorEvent: (cb: (envelope: AdvisorEventEnvelope) => void) => () => void

  /**
   * Team workspaces (experimental). Every call refuses while
   * {@link ExperimentFlags.teamWorkspaces} is off.
   */
  team: {
    /**
     * GitHub CLI and Azure CLI sign-ins. `ghAccounts` lists every GitHub account
     * the CLI is signed in to; the other `gh*` fields describe `account` (the
     * CLI's active account when absent).
     */
    envStatus: (account?: string) => Promise<TeamEnvStatus>
    /**
     * Open a terminal to sign in to GitHub; poll envStatus. With `account`, that
     * account's sign-in is refreshed (adding permissions); otherwise `signedIn`
     * refreshes the active account and `false` signs in to another account.
     * `deleteRepo` also asks for permission to delete repositories. The CLI's
     * active account stays the same.
     */
    githubSignIn: (signedIn: boolean, deleteRepo?: boolean, account?: string) => Promise<ProcResult>
    /** GitHub accounts that can own a workspace set up as `account` (it and its organizations). */
    owners: (account?: string) => Promise<TeamOwnersResult>
    /**
     * Repositories `account` could set a workspace up in: private or internal,
     * administered by it, and not team workspaces yet (suggestions only).
     */
    repos: (account?: string) => Promise<TeamReposResult>
    /** Fabric capacities for the workspace's apps (via the Azure CLI). */
    capacities: () => Promise<FabricCapacitiesResult>
    /** Set up a new team workspace automatically; progress on `team:progress` (scope). */
    create: (request: TeamCreateRequest, scope: string) => Promise<TeamActionResult>
    /** Continue an interrupted setup, optionally with an existing app registration. */
    resumeSetup: (
      workspaceId: string,
      scope: string,
      existingClientId?: string
    ) => Promise<TeamActionResult>
    /** What abandoning an unfinished setup would delete. Changes nothing. */
    abandonPlan: (workspaceId: string) => Promise<TeamAbandonPlan>
    /**
     * Delete what an unfinished setup created and forget the workspace here;
     * progress on `team:progress` (scope).
     */
    abandonSetup: (workspaceId: string, scope: string) => Promise<TeamActionResult>
    /** Stop waiting on a long operation (setup verification or publish). */
    cancel: (key: string) => Promise<boolean>
    /**
     * Pending invitations and team workspaces `account` can join; without it,
     * those of every signed-in account, each marked with its account.
     */
    joinOptions: (account?: string) => Promise<TeamJoinOptions>
    /** Accept an invitation as `account` and join the workspace. */
    acceptInvitation: (invitationId: number, repo: string, account?: string) => Promise<TeamActionResult>
    /** Join a workspace `account` can already change (`owner/name`). */
    join: (repo: string, account?: string) => Promise<TeamActionResult>
    /** The workspace's apps, refreshed from GitHub. */
    detail: (workspaceId: string) => Promise<TeamWorkspaceDetail>
    /** Forget a workspace on this computer (work on GitHub is kept). */
    leave: (workspaceId: string) => Promise<ProjectsState>
    /** Delete a workspace (owners): identity removed, repo archived. */
    delete: (workspaceId: string, deleteFabric: boolean) => Promise<TeamActionResult>
    /** Open a team app on a working branch (resuming your open changes). */
    openProject: (workspaceId: string, folder: string) => Promise<TeamActionResult>
    /** Create a new app in a team workspace (streams on `create:project`). */
    createProject: (workspaceId: string, input: CreateProjectInput) => Promise<TeamActionResult>
    /** Copy a local project into a team workspace as a new team app. */
    moveProject: (workspaceId: string, projectId: string) => Promise<TeamActionResult>
    /** Remove an app from the workspace (owners), optionally deleting its Fabric apps. */
    removeProject: (
      workspaceId: string,
      folder: string,
      deleteApps: boolean
    ) => Promise<TeamActionResult>
    /** Save the app's changes to its working branch (its draft pull request, which deploys nothing until you publish). */
    sync: (projectId: string, message: string) => Promise<TeamActionResult>
    /** Working state; `refresh` also asks GitHub (PR, deployments, pipeline run). */
    status: (projectId: string, refresh: boolean) => Promise<TeamSessionStatus>
    /** Bring in teammates' published changes; `keepConflicts` leaves them for Copilot. */
    update: (projectId: string, keepConflicts: boolean) => Promise<TeamActionResult>
    /** Throw away unpublished changes and start fresh from the published app. */
    discard: (projectId: string) => Promise<TeamActionResult>
    runLog: (projectId: string, runId: number) => Promise<string>
    /** Publish (progress on `team:progress` with scope = projectId). */
    publish: (projectId: string, confirmDataLoss: boolean) => Promise<TeamActionResult>
    reviewRequests: () => Promise<TeamReviewRequest[]>
    approve: (workspaceId: string, prNumber: number) => Promise<TeamActionResult>
    members: (workspaceId: string) => Promise<TeamMembersResult>
    invite: (
      workspaceId: string,
      login: string,
      owner: boolean,
      email?: string
    ) => Promise<TeamActionResult>
    grantFabricAccess: (workspaceId: string, email: string, login?: string) => Promise<TeamActionResult>
    /** People who can open the workspace's apps in Fabric (owners). */
    fabricAccess: (workspaceId: string) => Promise<TeamFabricAccess>
    revokeFabricAccess: (workspaceId: string, principalId: string) => Promise<TeamActionResult>
    /** Remove a member (and the Fabric access given to them from this computer). */
    removeMember: (workspaceId: string, login: string, invitationId?: number) => Promise<TeamActionResult>
    setRequireReview: (workspaceId: string, require: boolean) => Promise<TeamActionResult>
    health: (workspaceId: string) => Promise<TeamHealth>
    /** Fix what the health check found, then verify the pipeline. */
    repair: (workspaceId: string, scope: string) => Promise<TeamActionResult>
    /**
     * Use another GitHub account the CLI is signed in to for this workspace. It
     * must be able to change the repository.
     */
    setAccount: (workspaceId: string, account: string) => Promise<TeamActionResult>
    /** Where the workspace's pipeline runs (owners). */
    runner: (workspaceId: string) => Promise<TeamRunnerInfo>
    /**
     * Choose where the pipeline runs (owners): a runner group and/or labels, or
     * neither for the organization's choice or GitHub-hosted runners.
     */
    setRunner: (workspaceId: string, runner: TeamRunner) => Promise<TeamActionResult>
    /** Apps, working copies, deployments, pipeline runs and members (workspace map). */
    map: (workspaceId: string) => Promise<TeamMap>
    /** The pipeline's recent runs, with the steps of those in progress. */
    activity: (workspaceId: string) => Promise<TeamActivity>
    /** A working copy's changes: a pull request's, or your copy here (with unsaved edits). */
    diff: (workspaceId: string, folder: string, prNumber?: number) => Promise<TeamDiff>
    /** Apps' config (data model, functions, connectors), published and in working copies. */
    resources: (workspaceId: string, requests: TeamResourceRequest[]) => Promise<TeamResources>
    /**
     * Diagnose a failed team operation with Copilot (read-only checks plus a
     * streamed answer on `team:diagnosis`); stop it with `cancel(diagnosisId)`.
     */
    diagnose: (request: TeamDiagnoseRequest) => Promise<TeamDiagnosisResult>
    onDiagnosis: (cb: (envelope: TeamDiagnosisEnvelope) => void) => () => void
    onProgress: (cb: (event: TeamProgressEvent) => void) => () => void
  }

  /** Each project's local backend (rayfin-local); see {@link LocalBackendApi}. */
  local: LocalBackendApi
  apps: InstalledAppsApi
  security: SecurityCheckApi
  /** The project terminal; see {@link TerminalApi}. */
  terminal: TerminalApi
}

/* ------------------------------------------------------------------ *
 * Local backend (rayfin-local)
 *
 * Every personal project runs its whole Rayfin backend and its Vite on this
 * computer under the bundled rayfin-local. These mirror the Rust DTOs in
 * `types.rs` and rayfin-local's host contract (version 1). Fields rayfin-local
 * doesn't send are `null` or empty.
 * ------------------------------------------------------------------ */

/** Where a project's local backend is in its lifecycle (`local:state`). */
export type LocalBackendState = 'stopped' | 'starting' | 'running' | 'restarting' | 'error'

/** Who the app signs in as automatically: `developer`, `none` or `user:<username>`. */
export type LocalSignInAs = 'developer' | 'none' | `user:${string}`

/** How to start a project's local backend. */
export interface LocalStartOptions {
  /** Apply a schema change that loses data (`--force-schema`), for this start only. */
  forceSchema?: boolean
  /** Start from an empty database (`--reset`), for this start only. */
  reset?: boolean
  /** Who the app signs in as. Restarts keep it. */
  signInAs?: LocalSignInAs
}

/** The Rayfin SDK an app uses, and whether rayfin-local implements it. */
export interface LocalSdk {
  /** `null` when the packages aren't installed. */
  version: string | null
  supported: boolean
}

export interface LocalConnector {
  name: string
  type: string
  /** `false` for connector types that run only on Fabric (rayfin-local answers 501). */
  supported: boolean
}

/** What the running app offers. */
export interface LocalFeatures {
  data: { enabled: boolean; entities: string[] }
  functions: { enabled: boolean; names: string[] }
  storage: { enabled: boolean; folders: string[] }
  /** `fabric`: the local Fabric sign-in page; `password`: username and password sign-in. */
  auth: { enabled: boolean; fabric: boolean; password: boolean }
  connectors: LocalConnector[]
}

/** Everything started: where the app and its backend answer. */
export interface LocalReady {
  /** The app's own dev server (show this in the preview); `null` without a frontend. */
  appUrl: string | null
  apiUrl: string
  /** The local Fabric host that embeds the app; `null` when the app has no Fabric sign-in. */
  embedUrl: string | null
  portalUrl: string | null
  dataDir: string | null
  signInAs: { kind: 'developer' | 'user' | 'none'; [key: string]: unknown } | null
  sdk: LocalSdk | null
  features: LocalFeatures
  time: string | null
}

/** The app model was analyzed. `ok: false` while running keeps the previous model. */
export interface LocalAnalysis {
  ok: boolean
  sdk: LocalSdk | null
  entities: string[]
  storageFolders: string[]
  message: string | null
  time: string | null
}

/** The database was brought up to date with the model, or wasn't. */
export interface LocalSchema {
  result: 'unchanged' | 'applied' | 'refused' | 'failed'
  changes: string[]
  /** `refused`: the data the change would lose. `applied` with `forceSchema`: what it dropped. */
  losses: string[]
  message: string | null
  /** A change made while serving (a refused one keeps the previous schema). */
  live: boolean
  time: string | null
}

export interface LocalFunctions {
  state: 'building' | 'ready' | 'failed' | 'off'
  names: string[]
  /** With `failed`: one compiler message each. */
  errors: string[]
  message: string | null
  /**
   * Why the functions' generated types (`src/types.ts` with `AppFunctionsSchema`, and
   * `src/secrets.generated.ts`) couldn't be regenerated; `null` while they're current.
   */
  typesError: string | null
  time: string | null
}

export interface LocalVite {
  state: 'ready' | 'exited' | 'restarting' | 'failed'
  url: string | null
  version: string | null
  message: string | null
  time: string | null
}

/** `rayfin.yml`, `rayfin-local.toml` or a secret's value changed while serving. */
export interface LocalConfigChanged {
  /** Applied on the same ports; a new `ready` follows. */
  applied: boolean
  /** Fabricator restarts the backend by itself. */
  restartRequired: boolean
  what: string[]
  message: string | null
  time: string | null
}

/** {@link LocalProblem} codes: rayfin-local's (stable, documented in its contract) and Fabricator's. */
export type LocalProblemCode =
  | 'node-missing'
  | 'node-too-old'
  | 'project-not-found'
  | 'config-invalid'
  | 'packages-missing'
  | 'sdk-unsupported'
  | 'analysis-failed'
  | 'schema-refused'
  | 'schema-failed'
  | 'port-in-use'
  | 'already-serving'
  | 'vite-failed'
  | 'functions-build-failed'
  /** The functions' generated types couldn't be regenerated (`functions.typesError` says why). */
  | 'functions-types-failed'
  | 'secret-missing'
  | 'anonymous-role'
  | 'connector-unsupported'
  | 'azure-sign-in'
  | 'internal'
  /** The bundled rayfin-local is missing. */
  | 'binary-missing'
  /** It predates host contract 1 (rayfin-local 0.1.x). */
  | 'binary-too-old'
  /** It speaks a newer contract. */
  | 'binary-incompatible'
  /** Windows (antivirus, app control) refused to run it; `details.docs` says what to do. */
  | 'binary-blocked'
  | 'binary-failed'
  | 'spawn-failed'
  /** It exited unexpectedly and is being restarted (`state: 'restarting'`). */
  | 'exited'
  /** It exited unexpectedly too often; `details.lines` has its last output. */
  | 'crashed'

/** The structured data of a {@link LocalProblem}, by code. */
export interface LocalErrorDetails {
  /** `already-serving`: the other `serve`'s process (stop it with `local.stopExternal`) and URLs. */
  pid?: number
  appUrl?: string | null
  apiUrl?: string | null
  /** `schema-refused`: the data the change would lose. */
  losses?: string[]
  /** `packages-missing`: the folder to run `npm install` in. */
  dir?: string
  /** `port-in-use`. */
  port?: number
  /** `node-too-old`, `sdk-unsupported`, `binary-too-old`. */
  version?: string | null
  /** `sdk-unsupported`: the supported range. */
  supported?: string
  /** `secret-missing`, `connector-unsupported`. */
  name?: string
  /** `connector-unsupported`. */
  type?: string
  /** `anonymous-role`. */
  entities?: string[]
  /** `exited`, `crashed`. */
  exitCode?: number | null
  /** `exited`, `crashed`: the last lines of output. */
  lines?: string[]
  /** `binary-blocked`: what to do. */
  docs?: string
  [key: string]: unknown
}

/** A warning or an error. Act on `code`; `message` and `hint` are for people. */
export interface LocalProblem {
  code: LocalProblemCode | (string & Record<never, never>)
  message: string
  hint: string | null
  /** The backend stops after a fatal error. */
  fatal: boolean
  details: LocalErrorDetails | null
  time: string | null
}

/** How a run ended. */
export interface LocalStopped {
  reason: 'stdin-closed' | 'signal' | 'error' | 'backend-exited'
  exitCode: number | null
  time: string | null
}

/** A project's local backend: its state and the latest it reported (`local:state`). */
export interface LocalStatus {
  projectId: string
  state: LocalBackendState
  /** Grows with every change: keep the snapshot with the highest. */
  revision: number
  /** While starting: the last step (`starting`, `analysis`, `schema`, `functions`, `vite`). */
  phase: string | null
  pid: number | null
  /** rayfin-local's version. */
  version: string | null
  projectRoot: string | null
  /** The sign-in identity restarts keep. */
  signInAs: LocalSignInAs | null
  /** While running: the app's URLs and features. */
  ready: LocalReady | null
  analysis: LocalAnalysis | null
  schema: LocalSchema | null
  functions: LocalFunctions | null
  vite: LocalVite | null
  config: LocalConfigChanged | null
  /** This run's warnings, oldest first. */
  warnings: LocalProblem[]
  /**
   * Set by Fabricator: the app's Rayfin SDK, which rayfin-local doesn't
   * implement (`sdk-unsupported`), is of a newer line than the one it does. It
   * runs the app anyway, as rayfin-local does; some things may not work.
   */
  newerSdk: boolean
  /** The last error. With `state: 'error'`, why the backend isn't running. */
  error: LocalProblem | null
  stopped: LocalStopped | null
  /** Unexpected exits in the last two minutes. */
  crashes: number
  startedAt: string | null
  updatedAt: string | null
}

/** One line of a project's local backend output (`local:log`). */
export interface LocalLogEvent {
  projectId: string
  /** Grows with every line of the project: merge a fetched tail with live lines by it. */
  seq: number
  /** `vite`, `functions`, `build`, `rayfin-local`, `stderr`, `stdout` or `fabricator`. */
  source: string
  level: 'debug' | 'info' | 'warn' | 'error'
  line: string
  time: string
}

/** A local user of the app. */
export interface LocalUser {
  id: string
  username: string
  /** `null` when the username isn't an email address. */
  email: string | null
  createdAt: string | null
  /** How the user can sign in: `password`, `entra`. */
  signIn: string[]
  /** The developer's own account. */
  developer: boolean
}

/** Who the app signs in as automatically. */
export interface LocalIdentity {
  kind: 'developer' | 'user' | 'none'
  /** The user it signs in as (`developer`: `null` until first used). */
  user: LocalUser | null
}

/** A new sign-in identity. Changing it signs every local session out. */
export type LocalIdentityRequest =
  | { kind: 'developer' }
  | { kind: 'none' }
  /** `user`: a username or id; `create` makes a missing one. */
  | { kind: 'user'; user: string; create?: boolean }

export interface LocalEntity {
  name: string
  rows: number
}

export interface LocalColumn {
  name: string
  type: string
  /** Part of the primary key. */
  key: boolean
}

/** A page of an entity's rows, regardless of permissions, formatted as the data API formats them. */
export interface LocalRows {
  columns: LocalColumn[]
  rows: Record<string, unknown>[]
  total: number
}

/** A storage folder and the files stored in it locally. */
export interface LocalStorageFolder {
  name: string
  /** Its `@blob` class's name; `null` when the app no longer declares the folder. */
  displayName: string | null
  files: number
  /** The size of its files together, in bytes. */
  bytes: number
}

/** A stored file, regardless of its folder's rules. */
export interface LocalFile {
  id: string
  /** Its path in the folder, such as `team/2024/scan.pdf`. */
  path: string
  name: string
  /** In bytes. */
  size: number
  contentType: string
  /** The local user who first uploaded it; `null` for anonymous uploads. */
  ownerId: string | null
  createdAt: string | null
  updatedAt: string | null
  /** The app's own fields of the file. */
  fields: Record<string, unknown> | null
}

/** A page of a storage folder's files, in path order. */
export interface LocalFiles {
  files: LocalFile[]
  total: number
}

export interface LocalReloadResult {
  schema: LocalSchema | null
  config: LocalConfigChanged | null
}

/** Something wrong with the project's seed data (`rayfin/seed`), and where. */
export interface LocalSeedProblem {
  /** From the project root, such as `rayfin/seed/data/Todo.csv`. */
  file: string
  /** A JSON array's item (from 1), or a CSV file's line; `null` for the whole file. */
  row: number | null
  /** The field at fault. */
  field: string | null
  message: string
}

/** An entity's rows in the seed data. */
export interface LocalSeedEntity {
  name: string
  /** The file, from the project root (`seed` only). */
  file?: string
  rows: number
}

/** A storage folder's files in the seed data. */
export interface LocalSeedFolder {
  folder: string
  files: number
  /** Their size together (`seed` only). */
  bytes?: number
}

/** The project's seed data (`rayfin/seed`), checked without loading it. */
export interface LocalSeed {
  /** `rayfin/seed` holds seed data. */
  exists: boolean
  entities: LocalSeedEntity[]
  storage: LocalSeedFolder[]
  /** The user placeholders it uses, such as `$developer`. */
  users: string[]
  problems: LocalSeedProblem[]
}

/**
 * What loading the seed data did, or would do in a dry run: what it stored,
 * or (`ok: false`) the problems that kept it from changing anything.
 */
export interface LocalSeedLoad {
  ok: boolean
  dryRun: boolean
  entities: LocalSeedEntity[]
  storage: LocalSeedFolder[]
  problems: LocalSeedProblem[]
}

/** What saving the local data as seed data wrote to `rayfin/seed`. */
export interface LocalSeedSaved {
  entities: number
  rows: number
  files: number
  /** Stored files left out, each as `<folder>/<path>: <why>`. */
  skipped: string[]
}

/** Where a secret's local value comes from (never the value). */
export interface LocalSecret {
  name: string
  /** Listed under `secrets:` in `rayfin.yml`. */
  declared: boolean
  description: string | null
  /** `local`: `.rayfin-local/secrets.json`; `settings`: `local.settings.json`. */
  source: 'env' | 'local' | 'settings' | 'none'
}

/**
 * Why a `window.api.local` command failed. `code` is stable: the control API's
 * own codes, or `not-running`, `project-not-found`, `invalid`, `unreachable`,
 * `timeout`, `unauthorized`, `not-rayfin-local`, `cli-failed`, `save-failed`
 * and the `binary-*` codes of {@link LocalProblemCode}.
 */
export interface LocalCommandError {
  code: string
  message: string
  hint?: string
  /** The HTTP status the control API answered with. */
  status?: number
}

/**
 * `window.api.local`: each project's local backend. Commands reject with a
 * `LocalBackendError` (`localBackend.ts`), an `Error` carrying the
 * {@link LocalCommandError} fields. The data, user and identity commands, and
 * `reload` and `resetData`, need the backend running.
 */
export interface LocalBackendApi {
  /** Start the backend unless it runs. Resolves at once (`starting`); `onState` follows. */
  start: (projectId: string, options?: LocalStartOptions) => Promise<LocalStatus>
  /** Stop it (it gets 8 s after its stdin closes) and resolve once it has. */
  stop: (projectId: string) => Promise<LocalStatus>
  /** Stop it if it runs and start it with `options`. */
  restart: (projectId: string, options?: LocalStartOptions) => Promise<LocalStatus>
  status: (projectId: string) => Promise<LocalStatus>
  /** The last `limit` lines of output (default 500, at most 2000), oldest first. */
  logs: (projectId: string, limit?: number) => Promise<LocalLogEvent[]>
  /** Read `rayfin.yml`, the entities and the secrets again; `forceSchema` applies a change that loses data. */
  reload: (projectId: string, forceSchema: boolean) => Promise<LocalReloadResult>
  /** Delete every row, the local users and the stored files, without a restart. */
  resetData: (projectId: string) => Promise<void>
  users: (projectId: string) => Promise<LocalUser[]>
  /** Without a password the user can only be signed in by Fabricator. */
  addUser: (projectId: string, username: string, password?: string) => Promise<LocalUser>
  /** By username or id. */
  deleteUser: (projectId: string, user: string) => Promise<void>
  identity: (projectId: string) => Promise<LocalIdentity>
  /** Restarts keep it. */
  setIdentity: (projectId: string, identity: LocalIdentityRequest) => Promise<LocalIdentity>
  entities: (projectId: string) => Promise<LocalEntity[]>
  /** `limit` is at most 500. */
  rows: (
    projectId: string,
    entity: string,
    offset: number,
    limit: number,
    orderBy?: string,
    desc?: boolean
  ) => Promise<LocalRows>
  /** Delete every row of an entity; resolves with how many. */
  clearRows: (projectId: string, entity: string) => Promise<number>
  /** The storage folders, each with its number of files and their size. */
  storage: (projectId: string) => Promise<LocalStorageFolder[]>
  /** A page of a folder's files in path order, regardless of its rules; `limit` is at most 500. */
  files: (projectId: string, folder: string, offset: number, limit: number) => Promise<LocalFiles>
  /** A stored file's bytes, for a preview: the first `maxBytes` of them when given. */
  file: (projectId: string, folder: string, path: string, maxBytes?: number) => Promise<ArrayBuffer>
  /** Save a copy where the user chooses; resolves with where, or `null` when they cancel. */
  saveFile: (projectId: string, folder: string, path: string) => Promise<string | null>
  deleteFile: (projectId: string, folder: string, path: string) => Promise<void>
  /** Delete every file in a folder; resolves with how many. */
  clearFiles: (projectId: string, folder: string) => Promise<number>
  /** The project's seed data (`rayfin/seed`), checked without loading it. */
  seed: (projectId: string) => Promise<LocalSeed>
  /**
   * Replace the local data (every entity's rows and every stored file; the
   * local users stay) with the project's seed data. `dryRun` only finds what
   * loading would refuse. The seed data's problems resolve as `ok: false`.
   */
  loadSeed: (projectId: string, dryRun?: boolean) => Promise<LocalSeedLoad>
  /** Save the local data as the project's seed data, in place of the rows and files in `rayfin/seed`. */
  saveSeed: (projectId: string) => Promise<LocalSeedSaved>
  /** Works whether or not the backend runs. */
  secrets: (projectId: string) => Promise<LocalSecret[]>
  /** The value goes to rayfin-local through stdin; a running backend applies it by itself. */
  setSecret: (projectId: string, name: string, value: string) => Promise<void>
  deleteSecret: (projectId: string, name: string) => Promise<void>
  /** Stop the rayfin-local another program runs on the project (`already-serving`'s `details.pid`). */
  stopExternal: (projectId: string, pid: number) => Promise<void>
  /** Every project's status changes; returns an unsubscribe function. */
  onState: (cb: (status: LocalStatus) => void) => () => void
  /** Every project's output lines; returns an unsubscribe function. */
  onLog: (cb: (line: LocalLogEvent) => void) => () => void
  /**
   * Install the npm packages the backend reported missing (`packages-missing`),
   * with npm's output in the project's output. It doesn't start the backend:
   * start it again once this resolves.
   */
  installPackages: (projectId: string) => Promise<void>
  /**
   * Install the app's npm packages again after git changed its `package.json`
   * or lockfile (a pull, a merge or a switch of branch), with npm's output in
   * the project's output. A backend that runs stops for it and starts again.
   */
  reinstallPackages: (projectId: string) => Promise<void>
  /**
   * A published app's preview uses its published backend because this computer
   * can't run the app: journal it (`local.fallback`, for Help) and count it.
   * `reason` is what the preview says.
   */
  reportFallback: (
    projectId: string,
    code: 'sdk-unsupported' | 'connector-unsupported',
    reason: string
  ) => Promise<void>
}

/**
 * `window.api.apps`: apps installed from `.rayfin` files, each run on its own,
 * in a window of its own. The window's commands act on the window that calls
 * them: the page Fabricator shows in an app's window (`AppWindow`) uses them.
 */
export interface InstalledAppsApi {
  /** Every installed app, by name. */
  list: () => Promise<InstalledApp[]>
  /** Open an installed app in its window. */
  open: (key: string) => Promise<void>
  /** Remove an installed app, with its data and shortcut. Never rejects. */
  remove: (key: string) => Promise<AppActionResult>
  /** An app was installed, updated or removed, or its window opened or closed. */
  onChanged: (cb: () => void) => () => void
  /** What this app window is for. */
  window: () => Promise<AppWindowInfo>
  /** Install the file this window was opened with (progress on `onProgress`). Never rejects. */
  install: () => Promise<AppActionResult>
  /** Start this window's app (its state on `onState`); the window shows it once it's ready. */
  run: () => Promise<AppActionResult>
  /** This window's app's last output lines, oldest first. */
  logs: () => Promise<LocalLogEvent[]>
  /** Close this window, which stops its app. */
  close: () => Promise<void>
  /** Every installed app's backend status (`projectId` is the app's key). */
  onState: (cb: (status: LocalStatus) => void) => () => void
  onLog: (cb: (line: LocalLogEvent) => void) => () => void
  onProgress: (cb: (event: AppProgressEvent) => void) => () => void
  /** Fabricator asks the window `label` to look again at what it's for. */
  onWindow: (cb: (label: string) => void) => () => void
}
