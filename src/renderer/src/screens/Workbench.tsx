import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type JSX,
} from 'react'
import { getCurrentWindow, UserAttentionType } from '@tauri-apps/api/window'
import {
  type AdvisorFinding,
  type AppSelection,
  type AppSettings,
  type AppSnapshot,
  type AppVersions,
  type AuthStatus,
  type ChatAdvisorSummary,
  type ChatMessage,
  type ChatTurnResult,
  type DeployResult,
  type DevPortPlan,
  type DevServerResult,
  type PendingChanges,
  type PortConflict,
  type ProjectsState,
  type RayfinNewerRelease,
  type RayfinVersionInfo,
  type StudioProject,
  type SupportingReview,
  type UndoneTurn,
  type UnsupportedWorkspace
} from '@shared/ipc'
import CreateProjectScreen from '../components/CreateProjectScreen'
import CloneRepositoryScreen from '../components/CloneRepositoryScreen'
import AppPickerScreen from '../components/AppPickerScreen'
import { useRayAnnouncement } from '../components/mascot/stage'
import HomeView from '../components/HomeView'
import ManageProjectModal from '../components/ManageProjectModal'
import DeleteProjectModal from '../components/DeleteProjectModal'
import ExportProjectModal from '../components/ExportProjectModal'
import ImportProjectModal from '../components/ImportProjectModal'
import { displayPath } from '../components/projectDisplay'
import ConfirmModal from '../components/ConfirmModal'
import PortConflictModal, {
  hasPortChoice,
  type PortPromptContext
} from '../components/PortConflictModal'
import SettingsModal from '../components/SettingsModal'
import ShortcutsModal from '../components/ShortcutsModal'
import McpServersModal from '../components/mcp/McpServersModal'
import ChatDefaultsModal from '../components/ChatDefaultsModal'
import CustomInstructionsModal from '../components/CustomInstructionsModal'
import TrainingDataModal from '../components/training/TrainingDataModal'
import { applyUiScale, UI_SCALES } from '../theme'
import ChatPanel, { type UIChatMessage, type OutboundPrompt } from '../components/ChatPanel'
import { segmentsForStorage, segmentsFromStorage } from '../components/chat/storage'
import { filesChanged, mayChangeFiles } from '../components/chat/turnLayout'
import { interruptQuestions, planForStorage, planFromStorage } from '../chatPlan'
import { mostUrgent, useChatActivity, type ChatNews } from '../chatActivity'
import { ChatDrafts } from '../chatDrafts'
import { useChatEventStore } from '../chatEventStore'
import PreviewPane, {
  type DeployUiState,
  type PendingShot,
  type PreviewView
} from '../components/PreviewPane'
import SchemaChangeDialog from '../components/local/SchemaChangeDialog'
import { LOCAL_QUESTION } from '../components/local/problems'
import {
  backendStamp,
  changesLocalSupport,
  fallbackSdkVersion,
  hasFabricBackend,
  installedSdkVersion,
  isLocalBackendActive,
  localBackendStore,
  localFallbackCode,
  localFallbackReason,
  refusedSchemaLosses,
  retriesAfterTurn,
  toLocalBackendError,
  useLocalBackend
} from '../localBackend'
import DeploymentsControl from '../components/DeploymentsControl'
import { usePublishActivity, type RunNews } from '../components/pipelines/activity'
import { usePipelines } from '../components/pipelines/Pipelines'
import { usesPipeline } from '../components/pipelines/model'
import { resolve as destinationOf, runProgress } from '../components/pipelines/progress'
import { newerRayfin, publishesAfterTurn, recommendedUpdates, updatesTo } from '../localDevelopment'
import GitControl from '../components/GitControl'
import TeamPublishControl from '../components/team/TeamPublishControl'
import TeamMapView from '../components/team/map/TeamMapView'
import { useTeamActivity } from '../components/team/useTeamActivity'
import { withActivity } from '../components/team/appRun'
import { useTeamWork } from '../components/team/useTeamWork'
import ProjectDependencyGuard from '../components/ProjectDependencyGuard'
import WorkspaceStatus from '../components/WorkspaceStatus'
import { SuppressPreview, topLayerOpen } from '../overlay'
import RayfinVersionControl from '../components/RayfinVersionControl'
import StatusMenu from '../components/StatusMenu'
import AdvisorView from '../components/advisor/AdvisorView'
import KaizenView from '../components/kaizen/KaizenView'
import { buildPrompt, telemetryPrompt, type KaizenHandOff } from '../components/kaizen/prompts'
import { useKaizen } from '../components/kaizen/useKaizen'
import { AdvisorFixContext, type AdvisorFixLinks } from '../components/advisor/AdvisorFixSummary'
import { useAdvisor } from '../advisor/store'
import { fixOutcomes } from '../advisor/lifecycle'
import { fixPrompt, isVersionFinding } from '../advisor/prompts'
import BlueprintTab from '../components/blueprint/BlueprintTab'
import { rememberBeforeTurn } from '../components/blueprint/changes'
import AppGalleryView from '../components/gallery/AppGalleryView'
import { exampleKey } from '../components/gallery/ExamplesView'
import AskView, { ASK_MODEL_KEY } from '../components/ask/AskView'
import { ASK_FIX_PROMPT } from '../ask/fix'
import { indexProjects, useAskIndexer } from '../ask/indexer'
import {
  noteOpened,
  onGallerySnapshot,
  readGalleryOnce,
  searchableApps
} from '../components/gallery/memory'
import { writeCodeTab, type CodeTab } from '../components/codeTab'
import { useToast } from '../toast'
import { authErrorMessage } from '../authErrors'
import { useProjectRemovals, withoutProject, type RemovalChoice } from '../projectRemovals'
import { reportIssue as runReportIssue } from './reportIssue'
import { branchLabel } from './statusbar'
import { openDocs } from '../docsLinks'
import { HelpView } from '../components/help/HelpView'
import HelpUnavailableModal from '../components/help/HelpUnavailableModal'
import { DEPLOY_QUESTION } from '../components/help/parts'
import Spotlight from '../components/spotlight/Spotlight'
import { workbenchSearch } from '../components/spotlight/workbenchSearch'
import { isMac, modKey, shortcut } from '../platform'
import { Trans, translator, useTranslation } from '../i18n'
import { errorMessage, setErrorProject } from '../errorReport'
import { accountFacts, workbenchFacts } from '../helpFacts'
import type { HelpAction, HelpIssueDraft, InstalledApp } from '@shared/ipc'
import type { PipelineRun, PublishTarget } from '@shared/pipelines'
import { Codicon } from '../components/icons'
import { FabricatorMark } from '../components/FabricatorMark'
import AccountMenu from '../components/AccountMenu'
import AccountsModal from '../components/AccountsModal'
import SetupAttentionBar from '../components/SetupAttentionBar'
import { tenantLabel } from '../accounts'
import type { SetupAttention } from '../startup'
import {
  BackToProject,
  ProjectSwitcher,
  ProjectTabs,
  type ProjectView
} from '../components/AppBar'
import { DeploymentQueue } from '../deploymentQueue'
import { refusedAfterPublish, workspaceUses } from '../fabric'
import { useTouchUp, type PickSurface, type PreviewTrace } from '../pick/useTouchUp'
import { readStoredSelection, selectionOf, type ModelSelection } from '../modelSelection'
import { toProjectName } from '../projectName'
import { ThumbnailCapture } from '../thumbnails'
import {
  liveCount,
  projectTerminals,
  terminalFocused,
  terminalStore,
  useTerminalState
} from '../terminal/store'

/** Help's offered steps that open a browser or a folder rather than a place in the app. */
const HELP_ACTIONS_ELSEWHERE = new Set<HelpAction['id']>([
  'open-docs',
  'open-logs',
  'export-diagnostics',
  'report-issue'
])
/** How long the local backend's rebuild has to settle (an analysis, then the schema
 *  and functions it leads to) before the open page loads again, once. */
const LOCAL_RELOAD_SETTLE_MS = 500
/** How often an app that falls back for its Rayfin version has that version read again:
 *  a terminal can update its packages, which nothing else notices. */
const SDK_RECHECK_MS = 15_000
/** What Copilot gets once the user turned supporting items on during a turn: the new
 *  message's session has their tools and guidance, so chat carries on with the request. */
const SUPPORTING_CONTINUE_PROMPT =
  '[Fabricator: The user turned on Supporting items. Continue with their request: build the semantic model it needs with the supporting items tools, as their instructions say.]'
/** How long after a turn settles chat waits to continue with supporting items. */
const CONTINUE_DELAY_MS = 400

// Monaco is heavy (~7 MB); only load the code viewer when the Code tab is opened.
const CodeViewer = lazy(() => import('../components/CodeViewer'))
// xterm.js loads with the terminal the first time it's opened.
const TerminalPanel = lazy(() => import('../components/terminal/TerminalPanel'))

/** A supporting items card that can't go on once its turn is gone: one left
 *  waiting or working shows as interrupted. */
function settleSupporting(reviews: SupportingReview[] | undefined): SupportingReview[] | undefined {
  if (!reviews?.some((r) => r.state === 'pending' || r.state === 'working')) return reviews
  return reviews.map((r) =>
    r.state === 'pending' || r.state === 'working' ? { ...r, state: 'interrupted' as const } : r
  )
}

/** Hydrate a persisted message into a live (non-pending) UI message. */
function toUi(m: ChatMessage): UIChatMessage {
  return {
    ...m,
    segments: segmentsFromStorage(m.segments),
    plan: planFromStorage(m.plan),
    questions: m.questions && interruptQuestions(m.questions),
    supportingReviews: settleSupporting(m.supportingReviews),
    pending: false
  }
}

/** Strip transient fields (pending) before persisting to disk. A turn that's
 *  still pending at persist time was interrupted (the app closed mid-turn);
 *  mark it so the next launch can offer to resume it. An already-interrupted turn
 *  keeps the marker until it's resumed (which removes the message). */
function toStored(messages: UIChatMessage[]): ChatMessage[] {
  return messages.map(
    ({
      id,
      role,
      text,
      tools,
      segments,
      error,
      attachments,
      attachmentThumbs,
      pending,
      interrupted,
      elapsedMs,
      createdAt,
      plan,
      questions,
      supportingReviews,
      picks,
      advisor,
      data,
      files,
      prompt,
      fusion,
      turnId,
      stopped,
      before,
      after,
      undone
    }) => {
      const cutOff = (role === 'assistant' && pending) || interrupted
      return {
        id,
        role,
        text,
        // A turn cut off mid-command leaves a tool 'running'; settle it so the
        // reloaded transcript shows a finished (errored) tile, not a spinner.
        // A subagent still working is settled the same way.
        tools: cutOff
          ? tools.map((t) => {
              const settled = t.state === 'running' ? { ...t, state: 'error' as const } : t
              return t.agent?.state === 'running'
                ? { ...settled, agent: { ...t.agent, state: 'error' as const } }
                : settled
            })
          : tools,
        segments: segmentsForStorage(segments),
        error,
        attachments,
        attachmentThumbs,
        elapsedMs,
        createdAt,
        plan: planForStorage(plan, Boolean(cutOff)),
        questions: cutOff && questions ? interruptQuestions(questions) : questions,
        supportingReviews: cutOff ? settleSupporting(supportingReviews) : supportingReviews,
        interrupted: cutOff ? true : undefined,
        picks,
        advisor,
        data,
        files,
        prompt,
        fusion,
        // A finished assistant turn keeps its id: Collect training data rates it by it.
        turnId: role === 'assistant' && !cutOff ? turnId : undefined,
        stopped: stopped && !pending ? true : undefined,
        // A turn that never got to say how it left the app can't be undone.
        before: after ? before : undefined,
        after,
        undone
      }
    }
  )
}

/** The deployment a project's live preview on a Fabric backend takes its
 *  backend settings from: its published app, or a team app's deployments. */
function deploymentKey(project: StudioProject): string {
  if (project.team) {
    return `team|${project.team.preview?.itemId ?? ''}|${project.team.production?.itemId ?? ''}`
  }
  return `${project.workspace ?? ''}|${project.lastDeploy?.url ?? ''}`
}

/** Whether a project's most recent deploy failed and none has run since. */
function lastDeployFailed(project: StudioProject, deploy: DeployUiState | undefined): boolean {
  if (deploy?.running) return false
  return deploy?.result ? !deploy.result.ok : project.lastDeploy?.status === 'error'
}

/** The project's views, in the order of Ctrl+1 to Ctrl+5 (Cmd on macOS). */
const VIEW_KEYS: readonly ProjectView[] = ['build', 'code', 'blueprint', 'advisor', 'kaizen']

/** The least and most of the build view the chat takes, and how far an arrow key moves the divider. */
const SPLIT = { min: 0.2, max: 0.8, step: 0.02, bigStep: 0.1 }

/** Point someone in another app at this one (its taskbar button, or Dock icon).
 *  Nothing happens while Fabricator is in front. */
function requestAttention(): void {
  try {
    void getCurrentWindow()
      .requestUserAttention(UserAttentionType.Informational)
      .catch(() => {})
  } catch {
    // Only a hint: the app says the same thing inside.
  }
}

/** What a chat turn asked for, to name the version it saves: the user's words. */
function turnRequest(message: UIChatMessage | undefined): string {
  return message?.text.trim() ?? ''
}

/**
 * How the Rayfin upgrade hand-off tells Copilot the upgrade reaches Fabric, as
 * it's true for the app: a team app's pipeline publishes it once the user
 * publishes; a personal app is published as the turn finishes only while
 * turns publish, once it has been published before.
 */
function upgradeDelivery(project: StudioProject | undefined, turnsPublish: boolean): string {
  const dont = 'Do not run `rayfin up` or publish the app'
  if (project?.team) {
    return `${dont}: Fabricator runs it on this computer and saves the change, and the team pipeline publishes it when the user publishes.`
  }
  return turnsPublish && project?.lastDeploy?.url
    ? `${dont}: Fabricator runs it on this computer, and publishes it once this turn finishes.`
    : `${dont}: Fabricator runs it on this computer, and the user publishes it when they choose.`
}

/**
 * What an update to a Rayfin release newer than the recommended one tells
 * Copilot: why it needs care, which the user saw before choosing it.
 */
function newerUpdateNote(newer: RayfinNewerRelease): string {
  const notes: string[] = []
  if (!newer.isLatest) {
    notes.push(
      `Rayfin ${newer.version} isn't Rayfin's latest release yet (npm's \`latest\` tag), so it might be unstable.`
    )
  }
  if (!newer.runsLocally) {
    notes.push(
      `Fabricator's local backend doesn't run Rayfin ${newer.version} yet, so some things might not work as expected on this computer.`
    )
  }
  notes.push('I chose it anyway: make the change, and remind me of this in your summary.')
  return notes.join(' ')
}

interface Props {
  auth: AuthStatus
  /** What the launch's background check found that setup would have caught. */
  attention?: SetupAttention | null
  /** Leave for the setup screen (to fix tools); it re-checks everything. */
  onReviewSetup: () => void
  /** Recheck live auth without leaving the workbench; reject when verification fails. */
  onAuthChanged: () => Promise<void> | void
  settings: AppSettings | null
  onSettingsChange: (patch: Partial<AppSettings>) => void
  /** Called once, when the workbench is ready to be seen: its projects loaded
   *  and, with one open, that project's packages checked, its chat loaded and
   *  its preview showing something. The launch screen waits on it. */
  onSettled?: () => void
  /** Called once, when the projects first load: the open project's name, or
   *  null for Home. The launch screen says where it's headed. */
  onOpening?: (projectName: string | null) => void
}

export default function Workbench({
  auth,
  attention = null,
  onReviewSetup,
  onAuthChanged,
  settings,
  onSettingsChange,
  onSettled,
  onOpening
}: Props): JSX.Element {
  const { t } = useTranslation('workbench')
  const { t: pipe } = useTranslation('pipelines')
  const { t: kaizenText } = useTranslation('kaizen')
  const toast = useToast()
  const [versions, setVersions] = useState<AppVersions | null>(null)
  const [signingOut, setSigningOut] = useState(false)
  const [signingIn, setSigningIn] = useState(false)
  const [refreshingAuth, setRefreshingAuth] = useState(false)
  const [showAccounts, setShowAccounts] = useState(false)
  /** The MCP servers dialog, opened on adding a server when `adding`. */
  const [mcpDialog, setMcpDialog] = useState<{ adding: boolean; making?: boolean } | null>(null)
  /** The attention bar was dismissed for these problems (it returns for new ones). */
  const [dismissedAttention, setDismissedAttention] = useState<string | null>(null)
  const [authRefreshTarget, setAuthRefreshTarget] = useState<{
    projectId: string
    name: string
    tenant?: string
  } | null>(null)
  const [authRefreshLog, setAuthRefreshLog] = useState<string[]>([])
  const [authRefreshError, setAuthRefreshError] = useState<string | null>(null)
  const authRefreshProjectRef = useRef<string | null>(null)
  const authActionRef = useRef(false)
  const mountedRef = useRef(false)
  const [showSettings, setShowSettings] = useState(false)
  /** Chat defaults, opened from Settings or Search. */
  const [showChatDefaults, setShowChatDefaults] = useState(false)
  /** Custom instructions, opened from Settings or Search. */
  const [showCustomInstructions, setShowCustomInstructions] = useState(false)
  /** Training data (the Collect training data experiment), opened from Settings. */
  const [showTrainingData, setShowTrainingData] = useState(false)
  /** Every keyboard shortcut, opened from Search or Ctrl/Cmd+/. */
  const [showShortcuts, setShowShortcuts] = useState(false)
  /** The full-screen Help assistant, opened from the status bar or Ctrl/Cmd+J. */
  const [showHelp, setShowHelp] = useState(false)
  /** What Help was opened to ask, such as why a deploy failed. */
  const [helpQuestion, setHelpQuestion] = useState<string | null>(null)
  /** The static fallback shown when the assistant can't run. */
  const [showHelpOffline, setShowHelpOffline] = useState(false)
  /** Search (Ctrl/Cmd+K): projects, actions, docs and files, and Help answering inline. */
  const [showSearch, setShowSearch] = useState(false)
  /** Changes when the gallery reads a new list of Fabric apps, which Search lists. */
  const [, setGalleryRead] = useState(0)
  useEffect(() => onGallerySnapshot(() => setGalleryRead((n) => n + 1)), [])
  // Search lists Fabric apps: read them once when the gallery hasn't this session.
  useEffect(() => {
    if (showSearch) void readGalleryOnce()
  }, [showSearch])
  /** Help was opened from Search, to carry on the conversation started there. */
  const [helpContinues, setHelpContinues] = useState(false)
  /**
   * Help's share action, waiting for DeploymentsControl to open the dialog for
   * this project. Cleared as soon as the control acts on it, so returning to
   * the project later never opens the dialog again.
   */
  const [shareRequest, setShareRequest] = useState<{ projectId: string; nonce: number } | null>(
    null
  )
  const onShareRequestHandled = useCallback((nonce: number): void => {
    setShareRequest((current) => (current?.nonce === nonce ? null : current))
  }, [])
  /**
   * The failed-publish notice's Choose another workspace, waiting for
   * DeploymentsControl to open its workspace picker for this project.
   */
  const [chooseRequest, setChooseRequest] = useState<{ projectId: string; nonce: number } | null>(
    null
  )
  const onChooseRequestHandled = useCallback((nonce: number): void => {
    setChooseRequest((current) => (current?.nonce === nonce ? null : current))
  }, [])
  /**
   * Workspaces Fabric turned down an app in this session ("The feature is not
   * available"). The workspace picker marks them, and others on their capacity
   * or in their region: what Fabric answered, not a list of regions.
   */
  const [refusedWorkspaces, setRefusedWorkspaces] = useState<readonly UnsupportedWorkspace[]>([])
  const [projects, setProjects] = useState<ProjectsState | null>(null)
  /** The fullscreen new-project screen. */
  const [showCreate, setShowCreate] = useState(false)
  const [source, setSource] = useState<'repo' | AppSelection | null>(null)
  const showClone = source !== null
  const announce = useRayAnnouncement()
  /** The app gallery (experimental), when open: over Home, or over the project it was opened from. */
  const [gallery, setGallery] = useState<{ from: 'home' | 'project' } | null>(null)
  /** Ask your apps (experimental), when open: over Home, or over the project it was opened from. */
  const [askScreen, setAskScreen] = useState<{ from: 'home' | 'project' } | null>(null)
  /** The model Ask answers with, when one was picked there; else the chat default. */
  const [askModel, setAskModel] = useState<ModelSelection | null>(() => {
    try {
      return localStorage.getItem(ASK_MODEL_KEY) ? readStoredSelection(ASK_MODEL_KEY) : null
    } catch {
      return null
    }
  })
  const [opening, setOpening] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  /** Lazy-mount the Advisor view on first visit, then keep it mounted (hidden when
   * inactive) so an in-flight review's live feed/timer/results survive tab switches. */
  const [advisorMounted, setAdvisorMounted] = useState(false)
  /** When true, the projects launcher (HomeView) is shown ON TOP of the still-active
   * project — the project stays mounted in the background so any in-flight chat turn
   * or Advisor review keeps running. Cleared when the launcher is dismissed or a
   * different project is opened. Going to the launcher never deactivates a project;
   * only opening a *different* one closes the current. */
  const [showHome, setShowHome] = useState(false)
  /** The project whose dependencies are prepared (reported by ProjectDependencyGuard),
   *  so the app bar's tabs and deploy control follow the same gate as the pane. */
  const [depsReadyId, setDepsReadyId] = useState<string | null>(null)
  const onDepsReadyChange = useCallback((projectId: string, ready: boolean): void => {
    setDepsReadyId((current) => (ready ? projectId : current === projectId ? null : current))
  }, [])
  /** Launcher project-management and local-trash confirmation state. */
  const [managingProject, setManagingProject] = useState<StudioProject | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<StudioProject | null>(null)
  /** The project being exported. */
  const [exporting, setExporting] = useState<StudioProject | null>(null)
  /** Files waiting to be imported, one dialog at a time: picked here, or opened with Fabricator. */
  const [imports, setImports] = useState<string[]>([])
  /** Bumped whenever the working tree likely changed (deploy / chat turn). */
  const [gitRefresh, setGitRefresh] = useState(0)
  /** A user-initiated deploy paused by the "you have unpulled changes" warning. */
  const [confirmDeploy, setConfirmDeploy] = useState<{
    projectId: string
    workspace?: string
    itemName?: string
    behind: number
  } | null>(null)
  /** True while the deploy warning's "Get latest first" pull is running. */
  const [deployGuardBusy, setDeployGuardBusy] = useState(false)
  /** Friendly message when the warning's pull fails (keeps the modal open). */
  const [deployGuardError, setDeployGuardError] = useState<string | null>(null)
  /** Active project's local Rayfin (CLI + SDK) version + upgrade availability. */
  const [rayfinVer, setRayfinVer] = useState<RayfinVersionInfo | null>(null)
  /** The project `rayfinVer` is about. */
  const rayfinVerForRef = useRef<string | null>(null)
  /** A project opened from Home's "Update": its Rayfin update goes to Copilot once its versions are read. */
  const pendingRayfinUpdateRef = useRef<string | null>(null)
  /** A prompt queued for the chat composer (e.g. the Rayfin upgrade hand-off). */
  const [chatOutbound, setChatOutbound] = useState<(OutboundPrompt & { projectId: string }) | null>(
    null
  )
  /** Project content view: the build loop (chat + preview) or the code browser. */
  const [viewMode, setViewMode] = useState<ProjectView>('build')
  const [previewTrace, setPreviewTrace] = useState<PreviewTrace | null>(null)
  /** A pending request to open a specific file (and line) in the Code tab. */
  const [codeOpen, setCodeOpen] = useState<{ path: string; line?: number; nonce: number } | null>(null)
  /** A pending request to show one of the Code tab's views (History, from the deployment panel). */
  const [codeTab, setCodeTab] = useState<{ tab: CodeTab; nonce: number } | null>(null)
  /** What each project's next deploy would ship, for the deployment control. */
  const [pending, setPending] = useState<Record<string, PendingChanges | null>>({})
  /** The project whose running redeploy is on the full deploy screen rather than beside the app. */
  const [watchDeploy, setWatchDeploy] = useState<string | null>(null)
  /** New deployments being created, by project: the workspace and the name to show while they deploy. */
  const [newTargets, setNewTargets] = useState<Record<string, { workspace: string; label: string }>>({})
  const nameNewTarget = useCallback((projectId: string, workspace: string, label: string): void => {
    const name = label.trim()
    setNewTargets((all) => {
      const next = { ...all }
      if (name) next[projectId] = { workspace, label: name }
      else delete next[projectId]
      return next
    })
  }, [])
  /** A pending request to show a specific finding in the Advisor tab. */
  const [advisorOpen, setAdvisorOpen] = useState<{ id: string; nonce: number } | null>(null)
  /** Build-view focus: expand a single pane to fill the area (null = split). */
  const [focusPane, setFocusPane] = useState<'chat' | 'preview' | null>(null)
  /** Project-load overlay state, reported by PreviewPane, rendered centered over
   *  the whole build view (a project switch reloads chat + preview). */
  const [previewLoading, setPreviewLoading] = useState<{ name: string; fading: boolean } | null>(
    null
  )
  /** Chat's share of the build split (0..1); the rest goes to the preview. */
  const [chatFrac, setChatFrac] = useState<number>(() => {
    const v = parseFloat(localStorage.getItem('rayfin.splitFrac') ?? '')
    return Number.isFinite(v) && v >= SPLIT.min && v <= SPLIT.max ? v : 0.5
  })
  /** Changes to put the keyboard in the chat's message box. */
  const [focusChat, setFocusChat] = useState(0)
  /** True while the user is dragging the chat/preview divider. */
  const [resizing, setResizing] = useState(false)
  const panesRef = useRef<HTMLDivElement>(null)

  function onDividerDown(e: ReactMouseEvent): void {
    e.preventDefault()
    setResizing(true)
  }
  function onResizeMove(e: ReactMouseEvent): void {
    const el = panesRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const frac = Math.min(SPLIT.max, Math.max(SPLIT.min, (e.clientX - rect.left) / rect.width))
    setChatFrac(frac)
  }
  function endResize(): void {
    setResizing(false)
    setChatFrac((f) => {
      localStorage.setItem('rayfin.splitFrac', String(f))
      return f
    })
  }
  function splitAt(frac: number): void {
    setChatFrac(frac)
    localStorage.setItem('rayfin.splitFrac', String(frac))
  }
  /** The divider by keyboard: arrows move it (further with Shift), Home and End go to its ends, Enter resets it. */
  function onDividerKey(e: ReactKeyboardEvent): void {
    const step = e.shiftKey ? SPLIT.bigStep : SPLIT.step
    const next =
      e.key === 'ArrowLeft'
        ? chatFrac - step
        : e.key === 'ArrowRight'
          ? chatFrac + step
          : e.key === 'Home'
            ? SPLIT.min
            : e.key === 'End'
              ? SPLIT.max
              : e.key === 'Enter'
                ? 0.5
                : null
    if (next === null) return
    e.preventDefault()
    splitAt(Math.round(Math.min(SPLIT.max, Math.max(SPLIT.min, next)) * 100) / 100)
  }
  const [chats, setChats] = useState<Record<string, UIChatMessage[]>>({})
  const [deploys, setDeploys] = useState<Record<string, DeployUiState>>({})
  /** Live preview against a Fabric backend: per-project Vite dev-server state.
   *  For apps their local backend can't run (see `fallsBack`): every other app,
   *  team apps included, runs on its local backend (`useLocalBackend`). Present
   *  while a turn runs — started at turn start, cleared/stopped at turn end.
   *  While turns don't publish (always, for a team app), the open app's preview
   *  is `kept` running while the app is open. */
  const [devServers, setDevServers] = useState<
    Record<
      string,
      {
        status: 'starting' | 'running'
        url?: string
        backend?: DevServerResult['backend']
        kept?: boolean
        /** Kept on screen through the after-turn publish (beside it), and closed when it ends. */
        untilDeployed?: boolean
        /** The published app it took its backend settings from (see deploymentKey). */
        target?: string
      }
    >
  >({})
  const devServersRef = useRef(devServers)
  devServersRef.current = devServers
  /** Apps their local backend can't run (see `localFallbackReason`), by
   *  project: why their preview uses their backend in Fabric instead, through
   *  the dev server above. Kept until the local backend runs the app, so
   *  opening one again doesn't start its backend only to stop it. */
  const [fallbacks, setFallbacks] = useState<Record<string, string>>({})
  const fallbacksRef = useRef(fallbacks)
  fallbacksRef.current = fallbacks
  /** An app its local backend can't run, so it previews on its backend in
   *  Fabric (its published app, or a team app's deployment): known, or just
   *  reported by its backend. (Called after render.) */
  const fallsBack = useCallback((projectId: string): boolean => {
    if (fallbacksRef.current[projectId]) return true
    const project = projectsRef.current?.projects.find((p) => p.id === projectId)
    return (
      hasFabricBackend(project) && localFallbackReason(localBackendStore.get(projectId)) !== null
    )
  }, [])
  /** Local backends stopping (their app falls back), so a dev server waits for
   *  their ports. */
  const localStoppingRef = useRef<Map<string, Promise<unknown>>>(new Map())
  /** Which app each published app's preview shows: the one on this computer
   *  (the default) or the published one. */
  const [previewViews, setPreviewViews] = useState<Record<string, PreviewView>>({})
  /** Live local preview: a port conflict waiting on the user's choice. */
  const [portPrompt, setPortPrompt] = useState<{
    projectId: string
    context: PortPromptContext
    conflict: PortConflict
    busy: 'register' | 'stop' | null
    error: string | null
    log: string[]
  } | null>(null)
  const portPromptRef = useRef(portPrompt)
  portPromptRef.current = portPrompt
  /** Resolves the open port prompt with the chosen port, or null to skip. */
  const portResolveRef = useRef<((port: number | null) => void) | null>(null)
  /** Projects whose running turn goes without a live preview (skipped or unavailable). */
  const previewSkippedRef = useRef<Set<string>>(new Set())
  /** Region screenshots staged per project for the next chat message. */
  const [shots, setShots] = useState<Record<string, PendingShot[]>>({})
  /** What's typed but not sent in each project's chat (see ChatDrafts). */
  const [drafts] = useState(() => new ChatDrafts())
  useEffect(() => {
    const flush = (): void => drafts.flush()
    window.addEventListener('pagehide', flush)
    return () => {
      window.removeEventListener('pagehide', flush)
      flush()
    }
  }, [drafts])
  /** The project whose `rayfin up` is currently streaming (routes deploy:run logs). */
  const deployingIdRef = useRef<string | null>(null)
  /** Latest chats snapshot, for reading inside async callbacks / save timers. */
  const chatsRef = useRef(chats)
  chatsRef.current = chats
  /** Last transcript reference persisted per project. The debounce below compares
   *  against this so it only rewrites the (up to 1000-message) file of a project
   *  whose messages actually changed — not every hydrated project on each edit. */
  const savedChatsRef = useRef<Record<string, UIChatMessage[]>>({})
  /** Latest active project id, for guarding async (per-project) responses. */
  const activeIdRef = useRef<string | null>(null)
  activeIdRef.current = projects?.activeProjectId ?? null
  /** Draws the open project's thumbnail from its preview (for Home and the gallery). */
  const thumbnailCapture = useMemo(
    () => new ThumbnailCapture((projectId) => activeIdRef.current === projectId),
    []
  )
  useEffect(() => () => thumbnailCapture.cancel(), [thumbnailCapture])
  /** Projects whose persisted history has been loaded this session (keyed by projectId). */
  const hydratedRef = useRef<Set<string>>(new Set())
  /** Latest projects snapshot, for reading inside async callbacks. */
  const projectsRef = useRef(projects)
  projectsRef.current = projects
  /** The currently active project (or null). Declared early — effects depend on it. */
  const active = projects?.projects.find((p) => p.id === projects.activeProjectId) ?? null
  useEffect(() => {
    if (previewTrace && (viewMode !== 'blueprint' || previewTrace.projectId !== active?.id)) setPreviewTrace(null)
  }, [viewMode, previewTrace, active?.id])
  /** The open project's terminals, in the panel under its views. */
  const terminalState = useTerminalState()
  const activeTerminals = projectTerminals(terminalState, active?.id)
  /** A shell is in front in the panel, rather than the app's Output. */
  const shellShowing = activeTerminals.open && !activeTerminals.output
  /** The project whose preview first had something to show (see onSettled). */
  const [previewSettledId, setPreviewSettledId] = useState<string | null>(null)
  const onSettledRef = useRef(onSettled)
  onSettledRef.current = onSettled
  const settledRef = useRef(false)
  const activeChatLoaded = Boolean(active && chats[active.id] !== undefined)
  const onOpeningRef = useRef(onOpening)
  onOpeningRef.current = onOpening
  const openingToldRef = useRef(false)
  useEffect(() => {
    if (openingToldRef.current || !projects) return
    openingToldRef.current = true
    onOpeningRef.current?.(active?.name ?? null)
  }, [projects, active])
  useEffect(() => {
    if (settledRef.current || !projects) return
    if (active && !(depsReadyId === active.id && activeChatLoaded && previewSettledId === active.id)) {
      return
    }
    settledRef.current = true
    onSettledRef.current?.()
  }, [projects, active, depsReadyId, activeChatLoaded, previewSettledId])
  /** The workspaces your apps use, most recent first; the deploy pickers list them first. */
  const appWorkspaces = useMemo(() => workspaceUses(projects?.projects ?? []), [projects])
  const recentDeployWorkspaces = useMemo(() => appWorkspaces.map((u) => u.workspace), [appWorkspaces])
  // A share request that hasn't opened yet (the project was still preparing)
  // belongs to the project Help was answering about. Moving to another project
  // drops it, so it can't pop up when you come back later.
  useEffect(() => {
    setShareRequest((current) => (current && current.projectId !== active?.id ? null : current))
    setChooseRequest((current) => (current && current.projectId !== active?.id ? null : current))
  }, [active?.id])
  /** The Build chat for the active project is mid-turn. */
  const activeChatBusy = Boolean(
    active && (chats[active.id] ?? []).some((m) => m.role === 'assistant' && m.pending)
  )
  /** The open app's Rayfin versions as the app offers them: updates go to the
   *  release Fabricator recommends, the newest the local backend runs that
   *  isn't newer than Rayfin's latest, so the app keeps running on this
   *  computer (a team app too). */
  const projectOpen = Boolean(active)
  const versionInfo = useMemo(
    () => (rayfinVer && projectOpen ? recommendedUpdates(rayfinVer) : rayfinVer),
    [rayfinVer, projectOpen]
  )
  /** A newer release than that, such as a preview, offered too, with a warning. */
  const newerVersion = useMemo(() => newerRayfin(rayfinVer), [rayfinVer])
  /** Advisor state for the active project — owned here so the tab badge stays current. */
  const advisor = useAdvisor(active, {
    refreshKey: gitRefresh,
    versions: versionInfo,
    chatBusy: activeChatBusy
  })
  /** The preview surface Touch Up can run on, reported by the PreviewPane. */
  const [pickSurface, setPickSurface] = useState<PickSurface | null>(null)
  /** Accounts opens at this section (Model providers, from a model picker). */
  const [accountsAt, setAccountsAt] = useState<'providers' | null>(null)
  const openModelProviders = useCallback((): void => {
    setAccountsAt('providers')
    setShowAccounts(true)
  }, [])
  useEffect(() => {
    if (!showAccounts) setAccountsAt(null)
  }, [showAccounts])

  const onDevServerError = useCallback((reason: unknown): void => {
    const t = translator('workbench')
    toast.error(authErrorMessage(reason, t('preview.updateFailed')), {
      title: t('preview.title')
    })
  }, [toast])

  /** Local previews still stopping, so one starting next can wait for their ports. */
  const stoppingRef = useRef<Map<string, Promise<void>>>(new Map())
  /** Stop a project's live local preview (if any) and forget it. */
  const stopDevServer = useCallback(
    (projectId: string): void => {
      if (!devServersRef.current[projectId]) return
      setDevServers((all) => {
        const next = { ...all }
        delete next[projectId]
        return next
      })
      if (stoppingRef.current.has(projectId)) return
      const stopping = window.api.dev
        .stop(projectId)
        .catch(onDevServerError)
        .finally(() => stoppingRef.current.delete(projectId))
      stoppingRef.current.set(projectId, stopping)
    },
    [onDevServerError]
  )
  /** Projects removing in the background, any number at once (see projectRemovals). */
  const removals = useProjectRemovals({
    onSignedIn: onAuthChanged,
    // A live preview runs from the project's folder; stop it before the folder moves.
    // So do its terminals' shells, which would keep it in use on Windows.
    beforeTrash: async (project) => {
      stopDevServer(project.id)
      const terminals = projectTerminals(terminalStore.getState(), project.id).tabs.length > 0
      terminalStore.forget(project.id)
      await Promise.all([
        stoppingRef.current.get(project.id),
        terminals ? window.api.terminal.killAll(project.id).catch(() => undefined) : undefined
      ])
    },
    onRemoved: (project, next, appDeleted, supportingDeleted) => {
      const t = translator('workbench')
      setProjects((current) => (current ? withoutProject(current, project.id) : next))
      const said = supportingDeleted
        ? appDeleted
          ? t('remove.trashedAndAllDeleted')
          : t('remove.trashedAndSupportingDeleted')
        : appDeleted
          ? t('remove.trashedAndAppDeleted')
          : t('remove.trashed')
      toast.success(said, { title: t('remove.removed', { name: project.name }) })
    },
    onFailed: (project, error) =>
      toast.error(error, {
        title: translator('workbench')('remove.failed', { name: project.name })
      })
  })
  /** Projects being removed can't be opened or managed, so the switcher and Search leave them out. */
  const removingIds = useMemo(
    () =>
      new Set(
        Object.values(removals.removals)
          .filter((removal) => !removal.error)
          .map((removal) => removal.project.id)
      ),
    [removals.removals]
  )
  const listedProjects = useMemo(
    () => (projects?.projects ?? []).filter((p) => !removingIds.has(p.id)),
    [projects, removingIds]
  )
  /** Projects publishing right now, for Home's publish statuses. */
  const publishingIds = useMemo(
    () => new Set(Object.keys(deploys).filter((id) => deploys[id]?.running)),
    [deploys]
  )
  /** A Build chat turn is running for the project. */
  const isTurnRunning = useCallback(
    (projectId: string): boolean =>
      (chatsRef.current[projectId] ?? []).some((m) => m.role === 'assistant' && m.pending),
    []
  )

  const deployQueueRef = useRef(new DeploymentQueue())
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      deployQueueRef.current.cancelPending(translator('workbench')('publish.closedBeforeStart'))
      // Nothing else closes a live preview kept while turns don't publish (or
      // kept on screen through an after-turn publish) once the workbench is gone.
      for (const [projectId, server] of Object.entries(devServersRef.current)) {
        if (server.kept || server.untilDeployed) void window.api.dev.stop(projectId).catch(() => {})
      }
    }
  }, [])
  /** Project ids with a deployment reconcile in flight (dedupes overlapping calls). */
  const reconcilingRef = useRef<Set<string>>(new Set())
  /** Project ids currently being reconciled — drives a brief "checking" affordance. */
  const [reconciling, setReconciling] = useState<Set<string>>(new Set())

  const addShot = useCallback((key: string, shot: PendingShot): void => {
    setShots((all) => ({ ...all, [key]: [...(all[key] ?? []), shot] }))
  }, [])
  const shotsRef = useRef(shots)
  shotsRef.current = shots
  /** A staged picture was drawn on: `shot` takes the place of the one at `path`. */
  const replaceShot = useCallback((key: string, path: string, shot: PendingShot): void => {
    if (!(shotsRef.current[key] ?? []).some((s) => s.path === path)) {
      // It went out with a message while the drawing was being saved.
      void window.api.screenshot.cleanup([shot.path])
      return
    }
    setShots((all) => ({
      ...all,
      [key]: (all[key] ?? []).map((s) => (s.path === path ? shot : s))
    }))
    void window.api.screenshot.cleanup([path])
  }, [])
  /** Touch Up for the active project: elements picked in the preview wait in
   *  the chat composer, and regions clipped there join the next message. */
  const touchUp = useTouchUp(active?.id ?? null, viewMode === 'build' ? pickSurface : null, addShot)

  const removeShot = useCallback((key: string, path: string): void => {
    setShots((all) => ({ ...all, [key]: (all[key] ?? []).filter((s) => s.path !== path) }))
    void window.api.screenshot.cleanup([path])
  }, [])

  /** Staged pictures went out with a message: those at `paths`, or all of them. */
  const clearShots = useCallback((key: string, paths?: readonly string[]): void => {
    setShots((all) => ({
      ...all,
      [key]: paths ? (all[key] ?? []).filter((s) => !paths.includes(s.path)) : []
    }))
  }, [])

  const setMessagesFor = useCallback(
    (key: string, updater: (prev: UIChatMessage[]) => UIChatMessage[]): void => {
      setChats((all) => ({ ...all, [key]: updater(all[key] ?? []) }))
    },
    []
  )

  const refreshProjects = useCallback(async (): Promise<void> => {
    setProjects(await window.api.projects.state())
  }, [])
  /** A new version of a project's app is live, however it was published. */
  const wentLive = useCallback(
    (projectId: string): void => {
      // Draw the app again for Home and the gallery, from the published version.
      thumbnailCapture.published(projectId)
      // Give the published app a description in Fabric when it has none, for
      // everyone's gallery (best-effort; it never replaces one).
      void Promise.resolve()
        .then(() => window.api.gallery.describe(projectId))
        .catch(() => undefined)
      // Ask your apps now reads the published app.
      indexProjects([projectId])
    },
    [thumbnailCapture]
  )
  // Chat turns Fabric IQ on when you agree: its plugins show it on.
  useChatEventStore(setChats, () => void refreshProjects())

  /** Import these files, after any already waiting. */
  const queueImports = useCallback((paths: string[]): void => {
    setImports((waiting) => [...waiting, ...paths.filter((path) => !waiting.includes(path))])
  }, [])
  // .fabricator files opened with Fabricator: any waiting since it started, and
  // those opened while it runs. Each goes to the import dialog.
  useEffect(() => {
    const take = (): void => {
      window.api.projects.openedExports().then(queueImports, () => {})
    }
    take()
    return window.api.projects.onExportOpened(take)
  }, [queueImports])

  // Apps installed from .rayfin files, which Home lists.
  const [installedApps, setInstalledApps] = useState<InstalledApp[]>([])
  useEffect(() => {
    let alive = true
    const load = (): void => {
      window.api.apps.list().then(
        (apps) => {
          if (alive) setInstalledApps(apps)
        },
        () => {}
      )
    }
    load()
    const stop = window.api.apps.onChanged(load)
    return () => {
      alive = false
      stop()
    }
  }, [])

  /** Team workspaces (experimental): the backend hides them while this is off. */
  const teamEnabled = Boolean(settings?.experiments?.teamWorkspaces)
  /** Chat turns don't publish personal apps unless "Publish after each chat
   *  turn" is on in the published apps panel (see `publishesAfterTurn`): the
   *  changes stay on this computer until the user publishes them. */
  const manualDeploy = !publishesAfterTurn(settings)
  const manualDeployRef = useRef(manualDeploy)
  manualDeployRef.current = manualDeploy
  /** Pipelines can have steps on GitHub and Azure DevOps, which a team app's all go through. */
  const pipelineProviders = Boolean(settings?.experiments?.publishPipelines)
  const pipelineProject = useRef<string | undefined>(undefined)
  /** A team workspace preselected for New project ("New app" in a workspace). */
  const [newAppTeamId, setNewAppTeamId] = useState<string | null>(null)
  /** A community example picked in the gallery's Examples: New project starts from it. */
  const [newExample, setNewExample] = useState<{ key: string; name: string } | null>(null)
  const sendTeamPrompt = useCallback((projectId: string, display: string, prompt: string): void => {
    setViewMode('build')
    setChatOutbound({ id: `team-${Date.now()}`, projectId, display, prompt })
  }, [])
  /** Installs a team app's packages again after git changed them (see afterGitSync, set below). */
  const afterGitSyncRef = useRef<
    ((projectId: string, packagesChanged?: boolean) => Promise<void>) | null
  >(null)
  const teamWork = useTeamWork(active, {
    enabled: teamEnabled,
    toast,
    refreshProjects,
    sendToChat: sendTeamPrompt,
    onPackagesChanged: (projectId) => void afterGitSyncRef.current?.(projectId, true)
  })
  const teamWorkRef = useRef(teamWork)
  teamWorkRef.current = teamWork
  const isTeamProject = useCallback(
    (projectId: string): boolean =>
      Boolean(projectsRef.current?.projects.find((p) => p.id === projectId)?.team),
    []
  )
  const activeTeamWorkspace = active?.team
    ? projects?.teamWorkspaces?.find((w) => w.id === active.team?.workspaceId)
    : undefined
  /** The workspace overview, when open (over Home or the project it was opened from). */
  const [teamMap, setTeamMap] = useState<{
    workspaceId: string
    folder?: string
    from: 'home' | 'project'
    /** Open on the workspace's members and settings. */
    manage?: boolean
  } | null>(null)
  const mapWorkspace = teamMap ? projects?.teamWorkspaces?.find((w) => w.id === teamMap.workspaceId) : undefined
  // What the active team app's pipeline is doing, for the app bar's overview button.
  const teamRuns = useTeamActivity(
    teamEnabled && active?.team && !showHome && !teamMap && !gallery && !askScreen
      ? active.team.workspaceId
      : null
  )
  const openTeamMap = useCallback(
    (workspaceId: string, from: 'home' | 'project', folder?: string, manage?: boolean): void => {
      setGallery(null)
      setAskScreen(null)
      setTeamMap({ workspaceId, folder, from, manage })
    },
    []
  )
  // The overview closes when its workspace goes away (left, deleted, or the experiment turned off).
  useEffect(() => {
    if (teamMap && projects && !mapWorkspace) setTeamMap(null)
  }, [teamMap, projects, mapWorkspace])

  const openGallery = useCallback((from: 'home' | 'project'): void => {
    setTeamMap(null)
    setAskScreen(null)
    setGallery({ from })
  }, [])
  const closeGallery = useCallback((): void => setGallery(null), [])

  /** Ask your apps (experimental): an index of the projects here, kept current while it's on. */
  const askEnabled = Boolean(settings?.experiments?.askApps)
  useAskIndexer(askEnabled, projects?.projects)
  const openAsk = useCallback((from: 'home' | 'project'): void => {
    setTeamMap(null)
    setGallery(null)
    setAskScreen({ from })
  }, [])
  const closeAsk = useCallback((): void => setAskScreen(null), [])
  /** Kaizen (experimental): suggestions from how people use the published app. Not for team apps yet. */
  const kaizenEnabled = Boolean(settings?.experiments?.kaizen)
  const kaizenOffered = kaizenEnabled && Boolean(active) && !active?.team
  useEffect(() => {
    if (settings && !kaizenOffered) setViewMode((view) => (view === 'kaizen' ? 'build' : view))
  }, [settings, kaizenOffered])
  // Ask closes when its experiment is turned off.
  useEffect(() => {
    if (!askEnabled) setAskScreen(null)
  }, [askEnabled])

  const openMcpServers = useCallback((adding = false): void => setMcpDialog({ adding }), [])
  const openToolMaker = useCallback((): void => setMcpDialog({ adding: false, making: true }), [])

  // A live preview on a Fabric backend kept while turns don't publish ends when
  // you leave the app, as does one kept on screen through an after-turn
  // publish. One ends once its local backend runs the app.
  useEffect(() => {
    for (const [projectId, server] of Object.entries(devServers)) {
      if (!fallsBack(projectId)) {
        stopDevServer(projectId)
        continue
      }
      if ((server.kept || server.untilDeployed) && projectId !== active?.id)
        stopDevServer(projectId)
    }
  }, [devServers, active?.id, stopDevServer, fallsBack, fallbacks])

  // Showing or hiding team workspaces changes which projects the backend lists.
  // The first value seen is the one the projects were just loaded with.
  const listedTeamRef = useRef<boolean | null>(null)
  useEffect(() => {
    if (!settings) return
    const listed = listedTeamRef.current
    listedTeamRef.current = teamEnabled
    if (listed !== null && listed !== teamEnabled) void refreshProjects()
  }, [settings, teamEnabled, refreshProjects])

  /** Leaving a team app with unpublished changes: they're safe, but not live. */
  const remindUnpublished = useCallback((): void => {
    if (!active?.team) return
    const status = teamWorkRef.current.status(active.id)
    if (status && status.unpublished > 0) {
      const t = translator('workbench')
      toast.info(t('team.unpublished', { name: active.name }), { title: t('team.notPublished') })
    }
  }, [active, toast])

  const refreshAuthWithFeedback = useCallback(async (): Promise<void> => {
    if (!mountedRef.current) return
    try {
      await onAuthChanged()
    } catch (reason) {
      if (!mountedRef.current) return
      const t = translator('workbench')
      toast.error(authErrorMessage(reason, t('startup.verifySignIn', { ns: 'app' })), {
        title: t('auth.verifyFailedTitle')
      })
    }
  }, [onAuthChanged, toast])

  /** Re-read the active project's local Rayfin versions (after deploys / chat turns). */
  const refreshRayfinVer = useCallback(async (projectId: string): Promise<void> => {
    const info = await window.api.rayfin.versions(projectId)
    // Guard against a stale response after the user switches projects.
    if (activeIdRef.current === projectId) {
      rayfinVerForRef.current = projectId
      // The same versions again (read now and then, see SDK_RECHECK_MS) change nothing.
      setRayfinVer((current) => (JSON.stringify(current) === JSON.stringify(info) ? current : info))
    }
  }, [])

  // Keep sign-in/reset diagnostics alongside the failed deploy, including late log events.
  useEffect(() => {
    const off = window.api.onProcLog((event) => {
      if (event.channel === 'dev:register') {
        setPortPrompt((prompt) => prompt && { ...prompt, log: [...prompt.log, event.data] })
        return
      }
      const refreshing = event.channel === 'refresh:rayfin'
      if (refreshing) setAuthRefreshLog((log) => [...log, event.data])
      if (!refreshing && event.channel !== 'deploy:run' && event.channel !== 'login:rayfin') return
      const id = refreshing ? authRefreshProjectRef.current : deployingIdRef.current
      if (!id) return
      setDeploys((all) => {
        const cur = all[id] ?? { running: !refreshing, log: [] }
        return { ...all, [id]: { ...cur, log: [...cur.log, event.data] } }
      })
    })
    return off
  }, [])

  // A live preview that stopped serving and couldn't be started again: drop it,
  // so the preview shows the published app (or its placeholder), and say why.
  // (When it's started again, Fabricator reloads the preview itself.)
  useEffect(
    () =>
      window.api.dev.onState((event) => {
        if (event.state !== 'stopped' || !devServersRef.current[event.projectId]) return
        setDevServers((all) => {
          if (!all[event.projectId]) return all
          const next = { ...all }
          delete next[event.projectId]
          return next
        })
        const t = translator('workbench')
        toast.error(event.error ?? t('preview.stopped'), { title: t('preview.stoppedTitle') })
      }),
    [toast]
  )

  // Reconcile the active project's recorded deployment with on-disk reality
  // (`rayfin/.deployments.json`) whenever it changes. Opening an already-deployed
  // app then reflects its deployment (preview + chip) without forcing a redeploy;
  // disk is treated as the source of truth and re-synced on each open/select.
  useEffect(() => {
    const id = active?.id
    if (!id) return
    // A streaming deploy will hydrate the store itself — don't race it.
    if (deployingIdRef.current === id) return
    // Dedupe overlapping reconciles for the same project.
    if (reconcilingRef.current.has(id)) return
    reconcilingRef.current.add(id)
    setReconciling((s) => new Set(s).add(id))
    void (async () => {
      try {
        const next = await window.api.deploy.reconcile(id)
        // Apply only if the user hasn't switched projects meanwhile.
        if (activeIdRef.current === id) setProjects(next)
      } catch {
        /* best-effort: leave recorded state as-is on any failure */
      } finally {
        reconcilingRef.current.delete(id)
        setReconciling((s) => {
          const n = new Set(s)
          n.delete(id)
          return n
        })
      }
    })()
  }, [active?.id])

  const executeDeploy = useCallback(
    async (projectId: string, workspace?: string, itemName?: string): Promise<DeployResult> => {
      const t = translator('workbench')
      if (authActionRef.current) {
        const error = t('publish.waitForAuth')
        toast.error(error, { title: t('publish.paused') })
        return { ok: false, outcome: 'error', error }
      }
      deployingIdRef.current = projectId
      setDeploys((all) => ({ ...all, [projectId]: { running: true, log: [], startedAt: Date.now(), workspace } }))
      let result: DeployResult = { ok: false, outcome: 'error' }
      const request = (): Promise<DeployResult> =>
        window.api.deploy.run(projectId, workspace, itemName)
      try {
        try {
          result = await request()
          if (!mountedRef.current) return result
          // Retry once, only after sign-in and its app-level verification succeed.
          if (!result.ok && result.outcome === 'not-signed-in') {
            const login = await window.api.auth.loginRayfin(undefined, projectId)
            if (!mountedRef.current) return result
            if (!login.ok) {
              result = {
                ...result,
                error: authErrorMessage(login.error, t('auth.fabricSignInFailed'))
              }
            } else {
              await onAuthChanged()
              if (!mountedRef.current) return result
              result = await request()
              if (!mountedRef.current) return result
            }
          }
        } catch (reason) {
          if (!mountedRef.current) return result
          result = {
            ok: false,
            outcome: result.outcome,
            error: authErrorMessage(reason, t('publish.didNotFinishRetry'))
          }
        }
        // What Fabric answered, for the workspace picker: it turned the app down
        // in this workspace, or took it after all.
        const finished = result
        const target =
          workspace ?? projectsRef.current?.projects.find((p) => p.id === projectId)?.workspace
        setRefusedWorkspaces((all) => refusedAfterPublish(all, finished, target))
        if (
          !result.ok &&
          (result.outcome === 'not-signed-in' || result.outcome === 'auth-cache-error')
        ) {
          // Don't open more sign-in flows for publishes queued behind a failed login.
          deployQueueRef.current.cancelPending(t('publish.signInFirst'))
        }
        // A live preview kept on screen through this publish closes with it, in
        // the same render, so the published app (now with the changes) replaces it.
        if (devServersRef.current[projectId]?.untilDeployed) stopDevServer(projectId)
        setDeploys((all) => {
          const cur = all[projectId] ?? { running: false, log: [] }
          return { ...all, [projectId]: { ...cur, running: false, result } }
        })
        setWatchDeploy((watching) => (watching === projectId ? null : watching))
        // A new published app, once published, is named by the project's records.
        setNewTargets((all) => {
          if (!all[projectId] || all[projectId].workspace !== workspace) return all
          const next = { ...all }
          delete next[projectId]
          return next
        })
        // Publishing takes a while and the user may be on another tab, so still
        // surface failures wherever they are. Success needs no toast — it's
        // already reflected in the preview pane and the publish status — unless
        // another project is open by now.
        requestAttention()
        const name = projectsRef.current?.projects.find((p) => p.id === projectId)?.name
        const elsewhere = activeIdRef.current === projectId ? undefined : name
        if (!result.ok) {
          toast.error(result.error ?? t('publish.didNotFinish'), {
            title:
              result.outcome === 'not-ready'
                ? t('publish.notReadyTitle', { name })
                : elsewhere
                  ? t('publish.failedNamed', { name: elsewhere })
                  : t('publish.failedTitle')
          })
        } else {
          if (elsewhere) toast.success(t('publish.published', { name: elsewhere }))
          wentLive(projectId)
        }
        try {
          await refreshProjects()
        } catch (reason) {
          toast.error(authErrorMessage(reason, t('publish.refreshFailed')), {
            title: t('project.refreshFailedTitle')
          })
        }
        // Failures can reveal an expired session; never leave the app bar's account stale.
        await refreshAuthWithFeedback()
        return result
      } finally {
        deployingIdRef.current = null
        setGitRefresh((n) => n + 1)
        if (mountedRef.current) void refreshRayfinVer(projectId)
      }
    },
    [
      refreshProjects,
      refreshRayfinVer,
      toast,
      onAuthChanged,
      refreshAuthWithFeedback,
      stopDevServer,
      wentLive
    ]
  )
  const runDeploy = useCallback(
    (projectId: string, workspace?: string, itemName?: string): Promise<DeployResult> =>
      deployQueueRef.current.enqueue({ projectId, workspace, itemName }, executeDeploy),
    [executeDeploy]
  )

  /**
   * User-initiated publish funnel: warn first when the remote has changes the
   * user hasn't pulled (a fast, non-fetching divergence check), otherwise
   * publish straight away. Automatic publishes (post-turn) call runDeploy
   * directly and skip this guard so they never stall on a modal.
   */
  const requestUserDeploy = useCallback(
    async (projectId: string, workspace?: string, itemName?: string): Promise<void> => {
      // A chat turn holds the project's source until it finishes: publishing now could only fail.
      if ((chatsRef.current[projectId] ?? []).some((m) => m.role === 'assistant' && m.pending)) {
        const t = translator('workbench')
        toast.info(t('publish.waitForTurn'), { title: t('publish.waitForTurnTitle') })
        return
      }
      // Team apps are published by their pipeline: save to the working branch instead.
      if (isTeamProject(projectId)) {
        void teamWorkRef.current.afterTurn(projectId, 'Restore an earlier version')
        return
      }
      try {
        const div = await window.api.projects.git.divergence(projectId)
        if (div.behind > 0) {
          setDeployGuardError(null)
          setConfirmDeploy({ projectId, workspace, itemName, behind: div.behind })
          return
        }
      } catch {
        /* divergence is best-effort — fall through and publish */
      }
      void runDeploy(projectId, workspace, itemName)
    },
    [runDeploy, isTeamProject, toast]
  )

  // Switch the active Fabric deployment, then reflect the new URL/status.
  const switchDeployment = useCallback(
    async (projectId: string, workspace: string, byId: boolean): Promise<DeployResult> => {
      const result = await window.api.deploy.switch(projectId, workspace, byId)
      if (!result.ok) {
        if (result.outcome === 'not-signed-in') await refreshAuthWithFeedback()
        return result
      }
      setDeploys((all) => {
        const previous = all[projectId]
        return previous
          ? { ...all, [projectId]: { ...previous, result: undefined } }
          : all
      })
      await refreshProjects()
      setGitRefresh((n) => n + 1)
      return result
    },
    [refreshProjects, refreshAuthWithFeedback]
  )

  /** Close the port prompt, handing the chosen port (or null) to its waiter. */
  const settlePortPrompt = useCallback((port: number | null): void => {
    const resolve = portResolveRef.current
    portResolveRef.current = null
    setPortPrompt(null)
    resolve?.(port)
  }, [])

  // Settle a prompt left open when the workbench unmounts, so no turn waits forever.
  useEffect(() => () => portResolveRef.current?.(null), [])

  /** Plan the live preview's port again once what held it stopped: a port can take a moment to come free. */
  const replanPort = useCallback(async (projectId: string): Promise<DevPortPlan> => {
    let plan = await window.api.dev.plan(projectId)
    for (let tries = 0; tries < 8 && plan.port === undefined && plan.conflict; tries++) {
      await new Promise((resolve) => window.setTimeout(resolve, 250))
      plan = await window.api.dev.plan(projectId)
    }
    return plan
  }, [])

  /**
   * Pick the live preview's port. A free port that sign-in accepts is used
   * straight away. Another app's local backend, which keeps running after you
   * leave that app, makes way for it (it starts again when you open that app),
   * unless Copilot is working on that app. Otherwise, when every port is taken,
   * the user chooses (register another port, or stop what holds one). Resolves
   * null to go without.
   */
  const resolveLocalPort = useCallback(
    async (projectId: string, context: PortPromptContext): Promise<number | null> => {
      let plan = await window.api.dev.plan(projectId)
      const holder = plan.conflict?.holder
      if (holder?.kind === 'backend' && !isTurnRunning(holder.projectId)) {
        try {
          await window.api.local.stop(holder.projectId)
          plan = await replanPort(projectId)
        } catch {
          // The prompt below offers to stop it again.
        }
      }
      if (plan.port !== undefined) return plan.port
      const conflict = plan.conflict
      if (!conflict) return null
      if (!hasPortChoice(conflict, context)) {
        const t = translator('workbench')
        toast.info(t('port.skipped', { port: conflict.port }), { title: t('port.skippedTitle') })
        return null
      }
      portResolveRef.current?.(null)
      return new Promise<number | null>((resolve) => {
        portResolveRef.current = resolve
        setPortPrompt({ projectId, context, conflict, busy: null, error: null, log: [] })
      })
    },
    [toast, isTurnRunning, replanPort]
  )

  /** "Use port N": register it in rayfin.yml and push it to Fabric, then use it. */
  const registerPromptPort = useCallback(async (): Promise<void> => {
    const prompt = portPromptRef.current
    const port = prompt?.conflict.suggestedPort
    if (!prompt || port === undefined || prompt.busy) return
    const t = translator('workbench')
    setPortPrompt((p) => p && { ...p, busy: 'register', error: null, log: [] })
    const register = (): Promise<DeployResult> => window.api.dev.registerPort(prompt.projectId, port)
    let result: DeployResult
    try {
      result = await register()
      // Retry once, only after sign-in and its app-level verification succeed.
      if (!result.ok && result.outcome === 'not-signed-in') {
        const login = await window.api.auth.loginRayfin(undefined, prompt.projectId)
        if (login.ok) {
          await onAuthChanged()
          result = await register()
        } else {
          result = {
            ...result,
            error: authErrorMessage(login.error, t('auth.fabricSignInFailed'))
          }
        }
      }
    } catch (reason) {
      result = {
        ok: false,
        outcome: 'error',
        error: authErrorMessage(reason, t('port.registerFailed'))
      }
    }
    if (!mountedRef.current) return
    setGitRefresh((n) => n + 1)
    if (!result.ok) {
      setPortPrompt(
        (p) => p && { ...p, busy: null, error: result.error ?? t('port.registerFailed') }
      )
      if (result.outcome === 'not-signed-in' || result.outcome === 'auth-cache-error') {
        void refreshAuthWithFeedback()
      }
      return
    }
    settlePortPrompt(port)
  }, [onAuthChanged, refreshAuthWithFeedback, settlePortPrompt])

  /**
   * "Stop …": stop what holds the preferred port, then use that port: another
   * app's local backend through its supervisor, or the process the user was shown.
   */
  const stopPromptOccupant = useCallback(async (): Promise<void> => {
    const prompt = portPromptRef.current
    if (!prompt || prompt.busy) return
    const { holder, occupant, port } = prompt.conflict
    const backend = holder?.kind === 'backend' ? holder.projectId : null
    if (!backend && occupant === undefined) return
    const t = translator('workbench')
    setPortPrompt((p) => p && { ...p, busy: 'stop', error: null })
    let freed: number | undefined = port
    try {
      if (backend) {
        await window.api.local.stop(backend)
        freed = (await replanPort(prompt.projectId)).port
        if (freed === undefined) throw new Error(t('port.stillInUse', { port }))
      } else if (occupant) {
        await window.api.dev.freePort(port, occupant.pid)
      }
    } catch (reason) {
      if (!mountedRef.current) return
      setPortPrompt(
        (p) => p && { ...p, busy: null, error: authErrorMessage(reason, t('port.stopFailed')) }
      )
      return
    }
    settlePortPrompt(freed ?? port)
  }, [settlePortPrompt, replanPort])

  // Kick off the live preview of an app on a Fabric backend (one its local
  // backend can't run) when a turn starts: run the project's Vite dev server so edits
  // show live at localhost for the turn's duration. No-op when the project has
  // no locally installed Vite, and for an app that runs on its local backend,
  // whose own Vite shows the edits. A fresh turn waits for this (ChatPanel
  // awaits `onTurnStart`) so a port conflict is settled — and any new port
  // pushed — before Copilot starts; `plan` runs mid-turn, when nothing can be
  // pushed.
  const handleTurnStart = useCallback(
    async (projectId: string, context: PortPromptContext = 'turn'): Promise<void> => {
      if (!fallsBack(projectId)) return
      if (deployingIdRef.current === projectId) return // a publish owns the surface
      const existing = devServersRef.current[projectId]
      if (existing) {
        // Already starting / running; one kept while turns don't publish (or
        // through an after-turn publish) carries on.
        if (existing.kept || existing.untilDeployed) {
          setDevServers((all) =>
            all[projectId]
              ? {
                  ...all,
                  [projectId]: { ...all[projectId], kept: undefined, untilDeployed: undefined }
                }
              : all
          )
        }
        return
      }
      if (previewSkippedRef.current.has(projectId)) return // skipped for this turn
      // A local backend stopping (for this app's fallback, or as Local
      // development was turned off) still holds its ports.
      const stopping = localStoppingRef.current.get(projectId)
      if (stopping) await stopping
      let port: number | null
      try {
        port = await resolveLocalPort(projectId, context)
      } catch (reason) {
        onDevServerError(reason)
        return
      }
      if (port === null) {
        previewSkippedRef.current.add(projectId)
        return
      }
      if (!mountedRef.current || devServersRef.current[projectId]) return
      // A mid-turn prompt may outlast the turn; don't start a server it can't stop.
      const turnRunning = (chatsRef.current[projectId] ?? []).some((m) => m.role === 'assistant' && m.pending)
      if (context === 'plan' && !turnRunning) return
      const project = projectsRef.current?.projects.find((p) => p.id === projectId)
      const target = project ? deploymentKey(project) : undefined
      setDevServers((all) => ({ ...all, [projectId]: { status: 'starting', target } }))
      void (async () => {
        let res: DevServerResult
        try {
          res = await window.api.dev.start(projectId, port)
        } catch (err) {
          res = {
            ok: false,
            outcome: 'error',
            error: err instanceof Error ? err.message : String(err)
          }
        }
        if (!res.ok && res.outcome !== 'unsupported') {
          const t = translator('workbench')
          toast.error(res.error ?? t('preview.startFailed'), {
            title: t('preview.startFailedTitle')
          })
        }
        setDevServers((all) => {
          // The turn already ended (entry cleared in handleTurnComplete) — don't
          // resurrect a preview whose server was just stopped.
          if (!all[projectId]) return all
          if (res.ok && res.url) {
            return {
              ...all,
              [projectId]: { ...all[projectId], status: 'running', url: res.url, backend: res.backend }
            }
          }
          const next = { ...all }
          delete next[projectId]
          return next
        })
      })()
    },
    [toast, resolveLocalPort, onDevServerError, fallsBack]
  )

  /** The last app and published app a kept live preview was started for. */
  const keptAttemptRef = useRef<string | null>(null)
  /** Bumped to load the open app's local page again (see PreviewPane's
   *  `localReload`): after its local backend rebuilt what the page uses, or, on
   *  the published backend, after a turn that changed files while turns don't
   *  publish. */
  const [localReload, setLocalReload] = useState(0)
  /**
   * An app on its backend in Fabric (one its local backend can't run), while
   * turns don't publish (never, for a team app): that backend falls behind your
   * code, so the open app's live preview runs whenever the app is open, not
   * only during turns. One started for another published app is stopped, and
   * the next run starts it again with that published app's backend settings.
   */
  const keepLocalPreview = useCallback(
    async (projectId: string, target: string): Promise<void> => {
      const existing = devServersRef.current[projectId]
      if (existing) {
        if (existing.target !== target) stopDevServer(projectId)
        return
      }
      // Once per app and published app, so a preview that can't start isn't
      // retried in a loop; the next turn tries again.
      const attempt = `${projectId}|${target}`
      if (keptAttemptRef.current === attempt) return
      keptAttemptRef.current = attempt
      // A port is free again only once the preview holding it has exited.
      await Promise.all(stoppingRef.current.values())
      if (!mountedRef.current || isTurnRunning(projectId)) return
      await handleTurnStart(projectId)
      if (isTurnRunning(projectId)) return
      setDevServers((all) =>
        all[projectId] ? { ...all, [projectId]: { ...all[projectId], kept: true } } : all
      )
    },
    [handleTurnStart, isTurnRunning, stopDevServer]
  )

  /**
   * Install an app's packages again after git changed them, and restart the app
   * on them. Its local backend stops for the install and starts again after; a
   * preview on its published backend has its own dev server, which does the same.
   */
  const reinstallPackages = useCallback(
    async (projectId: string): Promise<void> => {
      const t = translator('workbench')
      const notice = toast.info(t('packages.installing'), {
        title: t('packages.changedTitle'),
        duration: 0
      })
      const kept = Boolean(devServersRef.current[projectId]?.kept)
      if (kept) {
        stopDevServer(projectId)
        await stoppingRef.current.get(projectId)
      }
      try {
        await window.api.local.reinstallPackages(projectId)
        toast.success(t('packages.installed'), { title: t('packages.installedTitle') })
      } catch (reason) {
        const failed = toLocalBackendError(reason)
        toast.error(failed.hint ? `${failed.message} ${failed.hint}` : failed.message, {
          title: t('packages.failedTitle')
        })
      } finally {
        toast.dismiss(notice)
        const project = projectsRef.current?.projects.find((p) => p.id === projectId)
        if (kept && project && mountedRef.current) {
          keptAttemptRef.current = null
          void keepLocalPreview(projectId, deploymentKey(project))
        }
      }
    },
    [toast, stopDevServer, keepLocalPreview]
  )

  /** The apps whose packages are being installed again, until that's done. */
  const installsRef = useRef(new Map<string, Promise<void>>())
  /**
   * After git changed the open app's files (a commit, pull, merge or switch of
   * branch): History and the rest read them again, and when its packages
   * changed, Fabricator installs them again.
   */
  const afterGitSync = useCallback(
    async (projectId: string, packagesChanged = false): Promise<void> => {
      setGitRefresh((n) => n + 1)
      if (!packagesChanged) return
      const installs = installsRef.current
      const both = [installs.get(projectId), reinstallPackages(projectId)]
      const installing: Promise<void> = Promise.all(both).then(() => {
        if (installs.get(projectId) === installing) installs.delete(projectId)
      })
      installs.set(projectId, installing)
      await installing
    },
    [reinstallPackages]
  )
  afterGitSyncRef.current = afterGitSync

  /** Projects whose saved conversation couldn't be read. */
  const unreadRef = useRef(new Set<string>())
  /** Show a project's saved conversation, before any messages newer than it. */
  const readChat = useCallback(async (projectId: string): Promise<void> => {
    const stored = await window.api.chat.history(projectId)
    unreadRef.current.delete(projectId)
    setChats((all) => {
      const saved = stored.map(toUi)
      const newer = all[projectId] ?? []
      if (newer.length > 0) return { ...all, [projectId]: [...saved, ...newer] }
      // It's as it is on disk, so there's nothing to save.
      savedChatsRef.current[projectId] = saved
      return { ...all, [projectId]: saved }
    })
  }, [])
  /** Save a project's conversation. One that couldn't be read is read first, so
   *  saving never replaces it; showing it then saves it with the new messages. */
  const saveChat = useCallback(
    async (projectId: string): Promise<void> => {
      if (unreadRef.current.has(projectId)) return readChat(projectId)
      const messages = toStored(chatsRef.current[projectId] ?? [])
      await window.api.chat.saveHistory(projectId, messages)
    },
    [readChat]
  )

  const openHistoryRef = useRef<(projectId: string) => void>(() => {})
  /** What each project's running turn started from. */
  const startsRef = useRef(new Map<string, AppSnapshot>())
  /** How each project's last turn left the app, known a moment after it ends, by the turn's message. */
  const endsRef = useRef(
    new Map<string, { turn?: string; after: Promise<string | undefined> }>()
  )
  const patchMessage = useCallback(
    (projectId: string, messageId: string, patch: Partial<UIChatMessage>): void =>
      setMessagesFor(projectId, (messages) =>
        messages.map((m) => (m.id === messageId ? { ...m, ...patch } : m))
      ),
    [setMessagesFor]
  )

  /**
   * A personal app's turn remembers what it starts from, unsaved changes and
   * all (the user's own edits, or what a stopped turn left): undoing it goes
   * back there, and undoes no more than the turn changed.
   */
  const startTurn = useCallback(
    async (projectId: string): Promise<void> => {
      startsRef.current.delete(projectId)
      if (isTeamProject(projectId)) return
      try {
        await endsRef.current.get(projectId)?.after
        const start = await window.api.projects.git.beforeTurn(projectId)
        if (!start) return
        startsRef.current.set(projectId, start)
        setMessagesFor(projectId, (messages) => {
          const turn = messages[messages.length - 1]
          return turn?.role === 'assistant' && turn.pending
            ? [...messages.slice(0, -1), { ...turn, before: start.files }]
            : messages
        })
      } catch (reason) {
        console.warn('Could not tell what the turn starts from', reason)
      }
    },
    [isTeamProject, setMessagesFor]
  )

  /**
   * Get an app ready for a turn, before it's sent. Packages being installed come
   * first: Copilot would find them half there, and its own npm would clash with
   * that install. Stopping the turn ends the wait.
   */
  const prepareTurn = useCallback(
    async (projectId: string, stopped: AbortSignal): Promise<void> => {
      const installs = installsRef.current
      if (installs.has(projectId)) {
        const say = (notice?: string): void =>
          setMessagesFor(projectId, (messages) =>
            messages.map((m) => (m.role === 'assistant' && m.pending ? { ...m, notice } : m))
          )
        say(translator('workbench')('packages.first'))
        const stop = new Promise((resolve) => stopped.addEventListener('abort', resolve))
        // Restoring a version meanwhile can start another.
        while (installs.has(projectId) && !stopped.aborted) {
          await Promise.race([installs.get(projectId), stop])
        }
        say(undefined)
        if (stopped.aborted) return
      }
      await Promise.all([
        handleTurnStart(projectId),
        startTurn(projectId),
        rememberBeforeTurn(projectId)
      ])
    },
    [handleTurnStart, startTurn, setMessagesFor]
  )

  /**
   * A turn that may have changed a personal app has ended. What a finished one
   * changed becomes a version, named after `request`; one that was stopped or
   * failed leaves it unsaved. The turn remembers how it left the app, so undoing
   * it later undoes nothing else. One whose changes can't be told from others,
   * such as when Copilot used git itself, can't be undone, nor is it saved
   * unless Copilot said it `edited` files: it may have meant to leave them so.
   */
  const endTurn = useCallback(
    async (
      projectId: string,
      turn: UIChatMessage | undefined,
      { request, finished, edited }: { request: string; finished: boolean; edited: boolean }
    ): Promise<string | undefined> => {
      const { git } = window.api.projects
      const start = startsRef.current.get(projectId)
      startsRef.current.delete(projectId)
      let after: string | undefined
      try {
        const left =
          start && !(finished && edited) ? await git.stoppedTurn(projectId, start) : undefined
        if (!finished) after = left ?? undefined
        else if (edited || left) {
          const saved = await git.saveTurn(projectId, request, start)
          if (saved.undoable) after = saved.commit
        }
      } catch (reason) {
        console.warn('Could not tell how the turn left the app', reason)
      }
      if (turn?.before) patchMessage(projectId, turn.id, after ? { after } : { before: undefined })
      return after
    },
    [patchMessage]
  )

  // After a chat turn, persist the transcript, save what a personal app's turn
  // changed as a version, and, when chat turns publish (see
  // `publishesAfterTurn`), publish what the agent changed.
  const afterTurn = useCallback(
    async (projectId: string, result: ChatTurnResult): Promise<void> => {
      const t = translator('workbench')
      previewSkippedRef.current.delete(projectId)
      const prompt = portPromptRef.current
      if (prompt?.projectId === projectId && prompt.context === 'plan' && !prompt.busy) settlePortPrompt(null)
      const team = isTeamProject(projectId)
      // A team app's turns never publish: its pipeline does, once you publish.
      const manual = manualDeployRef.current || team || pipelineProject.current === projectId
      const messages = [...(chatsRef.current[projectId] ?? [])].reverse()
      const lastUser = messages.find((m) => m.role === 'user')
      const answer = messages.find((m) => m.role === 'assistant')
      const projectPath = projectsRef.current?.projects.find((p) => p.id === projectId)?.path ?? ''
      // The files the turn changed: what Copilot reported, and the edits its
      // transcript shows (the "Changed" files under the answer), which can be
      // more.
      const turnFiles = [
        ...result.filesModified,
        ...(answer ? filesChanged(answer.tools, projectPath).map((file) => file.path) : [])
      ]
      const edited = turnFiles.length > 0
      // A personal app's turn that changed files is saved as a version, named
      // after what was asked, so History goes back turn by turn: while turns
      // don't publish, nothing else saves it. Copilot doesn't say what the
      // commands it ran changed, so git does. (A team app saves each turn to its
      // working branch, below.)
      const saving =
        !team && (edited || mayChangeFiles(answer?.tools ?? []))
          ? endTurn(projectId, answer, { request: turnRequest(lastUser), finished: result.ok, edited })
          : Promise.resolve(undefined)
      endsRef.current.set(projectId, { turn: answer?.id, after: saving })
      // Publishing after a turn updates the published app. A first publish is
      // the user's to start: it chooses where the app goes.
      const published = Boolean(
        projectsRef.current?.projects.find((p) => p.id === projectId)?.lastDeploy?.url
      )
      const fallback = fallsBack(projectId)
      if (!fallback) {
        // It runs on its local backend: the page took the turn's edits as they
        // came, and the backend rebuilt what they changed (the page loads again
        // for that, see below). A problem in the app that stopped the open app's
        // backend may be fixed now; another app's starts when it opens again.
        const open = activeIdRef.current === projectId
        if (open && retriesAfterTurn(localBackendStore.get(projectId))) {
          void window.api.local.start(projectId).catch(() => {})
        }
      } else {
        // An after-turn publish may follow. It runs beside the app, so the live
        // preview, which already shows this turn's changes, stays on screen
        // until the publish ends (see executeDeploy).
        const mayDeploy = result.ok && !manual && published
        if (devServersRef.current[projectId] && manual && activeIdRef.current === projectId) {
          // Turns don't publish: the open app's preview stays up while the app
          // is open, and reloads once when the turn changed files.
          setDevServers((all) =>
            all[projectId] ? { ...all, [projectId]: { ...all[projectId], kept: true } } : all
          )
          if (result.filesModified.length > 0) setLocalReload((n) => n + 1)
        } else if (devServersRef.current[projectId] && mayDeploy) {
          setDevServers((all) =>
            all[projectId]
              ? { ...all, [projectId]: { ...all[projectId], untilDeployed: true } }
              : all
          )
        } else if (devServersRef.current[projectId]) {
          // Stop the live preview, so the surface returns to the published app.
          stopDevServer(projectId)
        }
        // A change to its packages or rayfin.yml may let this computer run the
        // open app: its local backend starts to find out, while the preview
        // stays as it is.
        if (fallback && activeIdRef.current === projectId && changesLocalSupport(turnFiles)) {
          void window.api.local.start(projectId).catch(() => {})
        }
      }
      try {
        await refreshProjects()
      } catch (reason) {
        toast.error(authErrorMessage(reason, t('turn.refreshFailed')), {
          title: t('project.refreshFailedTitle')
        })
      }
      // History and the published app's check read the version this turn saved.
      await saving
      setGitRefresh((n) => n + 1)
      void saveChat(projectId).catch((reason) => {
        toast.error(authErrorMessage(reason, t('turn.saveChatFailed')), {
          title: t('turn.saveChatFailedTitle')
        })
      })
      // The agent may have changed the Rayfin deps (e.g. an upgrade) — re-check.
      void refreshRayfinVer(projectId).catch((reason) => {
        toast.error(authErrorMessage(reason, t('turn.versionCheckFailed')), {
          title: t('turn.versionCheckFailedTitle')
        })
      })
      if (!result.ok || !mountedRef.current) return
      // Team apps: save the turn to the working branch (its draft pull request,
      // which deploys nothing until the user publishes).
      if (team) {
        void teamWorkRef.current.afterTurn(projectId, lastUser?.text ?? '')
        return
      }
      // The changes stay on this computer until the user publishes them (see above
      // for an app that was never published).
      if (manual || !published) return
      // A preview kept for a publish that doesn't happen (or has ended) closes.
      const release = (): void => {
        if (devServersRef.current[projectId]?.untilDeployed) stopDevServer(projectId)
      }
      try {
        const changed = await window.api.deploy.hasChanges(projectId)
        if (changed) {
          // One that can't be read doesn't stand in the way: publishing itself checks again.
          const index = await window.api.pipelines.index(projectId).catch(() => undefined)
          if (index && usesPipeline(index)) {
            release()
            return
          }
        }
        // Publishing after each turn may have been turned off while that was checked.
        if (changed && mountedRef.current && !manualDeployRef.current) void runDeploy(projectId).finally(release)
        else release()
      } catch (reason) {
        release()
        if (!mountedRef.current) return
        toast.error(
          t('turn.autoPublishCheckFailed', {
            error: authErrorMessage(reason, t('turn.changesCheckFailed'))
          }),
          { title: t('turn.autoPublishFailedTitle') }
        )
      }
    },
    [
      refreshProjects,
      refreshRayfinVer,
      runDeploy,
      stopDevServer,
      toast,
      settlePortPrompt,
      isTeamProject,
      fallsBack,
      endTurn,
      saveChat
    ]
  )

  /** An earlier version was restored: everything that reads the app's files reads them again. */
  const afterRestore = useCallback(
    async (projectId: string, packagesChanged = false): Promise<void> => {
      indexProjects([projectId])
      await afterGitSync(projectId, packagesChanged)
    },
    [afterGitSync]
  )

  /** The turn each project is undoing, or bringing back, by its message. */
  const [undoing, setUndoing] = useState<Record<string, string | undefined>>({})
  /**
   * Undo the latest turn: put the app back to how the turn found it. Or, once
   * undone, bring its changes back. Each is a new version, so nothing is lost.
   * When the app changed since, that would be undone too: History shows its
   * versions to choose from instead.
   */
  const undoTurn = useCallback(
    async (projectId: string, messageId: string): Promise<void> => {
      const t = translator('workbench')
      const messages = chatsRef.current[projectId] ?? []
      const at = messages.findIndex((m) => m.id === messageId)
      const turn = messages[at]
      if (!turn?.before) return
      const { before, undone } = turn
      const failed = (reason: unknown): void => {
        toast.error(errorMessage(reason, t(undone ? 'undo.redoFailed' : 'undo.failed')), {
          title: t(undone ? 'undo.redoFailedTitle' : 'undo.failedTitle')
        })
      }
      setUndoing((all) => ({ ...all, [projectId]: messageId }))
      try {
        const last = endsRef.current.get(projectId)
        const after = turn.after ?? (last?.turn === messageId ? await last.after : undefined)
        const request = turnRequest(messages[at - 1])
        const result: UndoneTurn = after
          ? await window.api.projects.git.undoTurn(projectId, { before, after, undone }, request)
          : { ok: false, changedSince: true }
        if (result.changedSince) {
          toast.info(t('undo.changedSince'), {
            title: t('undo.changedSinceTitle'),
            action: { label: t('undo.openHistory'), run: () => openHistoryRef.current(projectId) }
          })
          return
        }
        if (!result.ok) {
          // What a stopped turn changed may have been saved by now.
          if (result.after) patchMessage(projectId, messageId, { after: result.after })
          return failed(result.error)
        }
        patchMessage(projectId, messageId, { after: result.after, undone: result.undone })
        // The chat doesn't wait for the app's packages, which can take a while.
        void afterRestore(projectId, result.packagesChanged)
      } catch (reason) {
        failed(reason)
      } finally {
        setUndoing((all) => ({ ...all, [projectId]: undefined }))
      }
    },
    [toast, patchMessage, afterRestore]
  )

  // Supporting items enabled during a turn need a new message whose session has their tools.
  const handleTurnComplete = useCallback(
    async (projectId: string, result: ChatTurnResult): Promise<void> => {
      try {
        await afterTurn(projectId, result)
      } finally {
        // What the turn changed in the app is what Ask your apps reads.
        if (result.ok) indexProjects([projectId])
        if (result.ok && result.continueWith === 'supporting-items') {
          window.setTimeout(() => {
            if (!mountedRef.current) return
            setChatOutbound({
              id: `supporting-${Date.now()}`,
              projectId,
              display: t('turn.continueSupporting'),
              prompt: SUPPORTING_CONTINUE_PROMPT
            })
          }, CONTINUE_DELAY_MS)
        }
      }
    },
    [afterTurn, t]
  )

  // Hydrate persisted chat history for the active project.
  useEffect(() => {
    if (!active) return
    const id = active.id
    if (hydratedRef.current.has(id)) return
    hydratedRef.current.add(id)
    readChat(id).catch((reason) => {
      unreadRef.current.add(id)
      const t = translator('workbench')
      toast.error(authErrorMessage(reason, t('chat.loadFailed')), {
        title: t('chat.loadFailedTitle')
      })
      setChats((all) => {
        if (all[id] !== undefined) return all
        const empty: UIChatMessage[] = []
        savedChatsRef.current[id] = empty
        return { ...all, [id]: empty }
      })
    })
  }, [active?.id, readChat, toast])

  // Hand a Rayfin upgrade to the Copilot agent: build a precise "from X → to Y"
  // prompt and queue it into the chat (the agent edits package.json + installs).
  // To the recommended release, or to `newer`, with why it needs care.
  // Returns false when there's nothing to upgrade.
  const requestRayfinUpdate = useCallback(
    (info: RayfinVersionInfo, newer?: RayfinNewerRelease): boolean => {
      const id = activeIdRef.current
      if (!id) return false
      const offer = newer ? updatesTo(info, newer.version) : info
      // Connector packages version with the CLI; npm's `latest` tag for them lags.
      const ups = offer.packages.filter(
        (p) =>
          p.upgradable && p.installed && p.latest && !/^@microsoft\/rayfin-connector/.test(p.name)
      )
      if (ups.length === 0) return false
      const project = projectsRef.current?.projects.find((p) => p.id === id)
      const lines = ups.map((p) => `- ${p.name}: ${p.installed} → ${p.latest}`).join('\n')
      const to = offer.latest ?? ups[0].latest
      const prompt =
        `Please upgrade this app's Rayfin packages to Rayfin ${to}.\n\n` +
        (newer ? `${newerUpdateNote(newer)}\n\n` : '') +
        'Set these exact versions in package.json, then run `npm install`:\n' +
        `${lines}\n\n` +
        'Keep every Rayfin SDK package (`@microsoft/rayfin-core`, `-client`, `-data`, `-auth`, ' +
        '`-auth-provider-fabric`, `-lib`, `-functions`, `-local-dev`) on the same version — they ship in lockstep. ' +
        'If the app uses Rayfin connector packages (`@microsoft/rayfin-connector*`), pin them to the ' +
        "new CLI version exactly (they ship in lockstep with the CLI; npm's `latest` tag lags).\n\n" +
        'After installing, check `node_modules/@microsoft/rayfin-guide/assets/docs/deprecations.md` ' +
        'and `known-limitations.md` for changes between these versions and update the app code so it ' +
        `still builds and runs. ${upgradeDelivery(project, !manualDeployRef.current && pipelineProject.current !== id)}`
      setViewMode('build')
      setFocusPane(null)
      setChatOutbound({
        id: `rayfin-up-${Date.now()}`,
        projectId: id,
        display: translator('workbench')('rayfin.updateTo', { version: to }),
        prompt
      })
      return true
    },
    []
  )

  // A Rayfin update asked for on Home goes to Copilot once the project is open
  // and its versions have been read.
  useEffect(() => {
    const id = pendingRayfinUpdateRef.current
    if (!id || !active || active.id !== id || !versionInfo || rayfinVerForRef.current !== id) return
    pendingRayfinUpdateRef.current = null
    if (!requestRayfinUpdate(versionInfo)) {
      toast.info(translator('workbench')('rayfin.noUpdate', { name: active.name }))
    }
  }, [active, versionInfo, requestRayfinUpdate, toast])

  // Hand Advisor findings to the Build chat so Copilot can fix them in one task.
  // Rayfin version findings on their own go through the upgrade hand-off.
  const handOffFindings = advisor.handOff
  const fixFindings = useCallback(
    (findings: AdvisorFinding[]): void => {
      const id = activeIdRef.current
      if (!id || findings.length === 0) return
      if (findings.every(isVersionFinding) && versionInfo && requestRayfinUpdate(versionInfo)) {
        handOffFindings(findings)
        return
      }
      const { display, prompt, summary } = fixPrompt(findings)
      setViewMode('build')
      setFocusPane(null)
      setChatOutbound({ id: `advisor-fix-${Date.now()}`, projectId: id, display, prompt, advisor: summary })
      handOffFindings(findings)
    },
    [handOffFindings, versionInfo, requestRayfinUpdate]
  )
  // A fix card's row opens its finding in the Advisor.
  const showAdvisorFinding = useCallback((findingId: string): void => {
    setAdvisorOpen({ id: findingId, nonce: Date.now() })
    setViewMode('advisor')
  }, [])
  // Fix cards in the Build chat follow their findings through the Advisor live.
  const advisorFixLinks = useMemo<AdvisorFixLinks>(() => {
    const outcomes = fixOutcomes(advisor.derived)
    return { outcome: (findingId) => outcomes.get(findingId), show: showAdvisorFinding }
  }, [advisor.derived, showAdvisorFinding])
  // Re-running a fix hands its still-open findings to Copilot again.
  const rerunAdvisorFix = (summary: ChatAdvisorSummary): void => {
    const open = new Set(advisor.derived.open.map((item) => item.finding.id))
    const again = summary.fixes.filter((fix) => open.has(fix.id))
    if (again.length) handOffFindings(again)
  }
  // Hand a slice of git history (a commit, a file's change, or a comparison) to
  // the Build chat so Copilot can act on it. Mirrors `fixWithCopilot`'s handoff,
  // but stages the context in the composer so the user adds their own request.
  const sendHistoryToChat = useCallback((display: string, prompt: string): void => {
    const id = activeIdRef.current
    if (!id) return
    setViewMode('build')
    setFocusPane(null)
    setChatOutbound({
      id: `history-${Date.now()}`,
      projectId: id,
      display,
      prompt,
      stage: true
    })
  }, [])

  // Open a project file (optionally at a line) in the Code tab.
  const openFileInCode = useCallback((path: string, line?: number): void => {
    setCodeOpen({ path, line, nonce: Date.now() })
    setViewMode('code')
  }, [])

  // Open the Code tab on its Secrets view (from the Blueprint's Secrets part).
  const openSecretsInCode = useCallback((): void => {
    const id = activeIdRef.current
    if (!id) return
    writeCodeTab(id, 'secrets')
    // A pending file request would land the Code tab in Files instead.
    setCodeOpen(null)
    setViewMode('code')
  }, [])

  // Open the Code tab on History, where what changed since the deployed version
  // shows (from the deployment panel's "See what changed").
  const openHistoryInCode = useCallback((): void => {
    const id = activeIdRef.current
    if (!id) return
    writeCodeTab(id, 'history')
    setCodeOpen(null)
    setCodeTab({ tab: 'history', nonce: Date.now() })
    setViewMode('code')
  }, [])
  // From a toast, which may outlast the project's time on screen.
  openHistoryRef.current = (projectId) => {
    if (activeIdRef.current !== projectId) return
    showProjectScreen()
    openHistoryInCode()
  }

  // Open the Code tab on one of its views (from Search).
  const showCodeTab = useCallback((tab: CodeTab): void => {
    const id = activeIdRef.current
    if (!id) return
    writeCodeTab(id, tab)
    setCodeOpen(null)
    setCodeTab({ tab, nonce: Date.now() })
    setViewMode('code')
  }, [])

  // A view request only applies while the Code tab is showing.
  useEffect(() => {
    if (viewMode !== 'code') setCodeTab(null)
  }, [viewMode])

  /** Check what the next deploy of `projectId` would ship (for the deployment control). */
  const refreshPending = useCallback(async (projectId: string): Promise<void> => {
    let next: PendingChanges | null = null
    try {
      next = await window.api.deploy.pending(projectId)
    } catch {
      // Unknown: the control just offers Redeploy.
    }
    if (mountedRef.current) setPending((all) => ({ ...all, [projectId]: next }))
  }, [])

  // Open a file referenced by an @-mention chip in chat (in the Code tab).
  const openMention = useCallback(
    (ref: string): void => {
      openFileInCode(ref.replace(/^@/, '').trim())
    },
    [openFileInCode]
  )

  // Hand a Model-tab prompt to the Build chat. `stage` drops the text in the
  // composer (for open-ended asks) instead of sending it immediately.
  const sendModelToChat = useCallback((display: string, prompt: string, stage = false): void => {
    const id = activeIdRef.current
    if (!id) return
    setViewMode('build')
    setFocusPane(null)
    setChatOutbound({
      id: `model-${Date.now()}`,
      projectId: id,
      display,
      prompt,
      stage
    })
  }, [])
  /** The git item's requests, such as resolving a merge's conflicts: sent at once. */
  const sendGitToChat = useCallback((display: string, prompt: string): void => {
    const id = activeIdRef.current
    if (!id) return
    setViewMode('build')
    setFocusPane(null)
    setChatOutbound({ id: `git-${Date.now()}`, projectId: id, display, prompt })
  }, [])
  /** Blueprint's Add Fabric data: the chat's own picker, whose picks wait in the composer. */
  const connectModelData = useCallback((): void => {
    const id = activeIdRef.current
    if (!id) return
    setViewMode('build')
    setFocusPane(null)
    setChatOutbound({
      id: `connect-${Date.now()}`,
      projectId: id,
      display: '',
      prompt: '',
      connectData: true
    })
  }, [])
  useEffect(() => {
    const id = projects?.activeProjectId
    if (!id) {
      setRayfinVer(null)
      return
    }
    setRayfinVer(null)
    void refreshRayfinVer(id)
  }, [projects?.activeProjectId, refreshRayfinVer])

  // Fabric sign-in goes through the open project's Rayfin CLI, so check it again
  // when another project opens. Not for the launch's first project: the app is
  // checking every account as it starts.
  const authProjectRef = useRef<string | null | undefined>(undefined)
  useEffect(() => {
    if (!projects) return
    const id = active?.id ?? null
    const previous = authProjectRef.current
    authProjectRef.current = id
    if (previous === undefined || !id || id === previous) return
    void refreshAuthWithFeedback()
  }, [projects, active?.id, refreshAuthWithFeedback])

  // Attribute recorded errors to the project the user is working in, so Help
  // can answer "why did *my* deploy fail?" without every call site passing an id.
  useEffect(() => {
    setErrorProject(active?.id)
  }, [active?.id])

  // Ctrl+J (Cmd+J on macOS) toggles Help from anywhere. Escape closing it is
  // handled by the overlay itself, which also needs to stop a running answer.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const chord = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey
      if (!chord || event.key.toLowerCase() !== 'j' || event.defaultPrevented) return
      event.preventDefault()
      toggleHelpRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // Ctrl+K (Cmd+K on macOS) opens Search from anywhere it can open. It listens in
  // the capture phase, so an editor or text box can't keep the shortcut. Once Search
  // is open, Ctrl+K is its own: it lists what the chosen result can do.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const chord = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey
      if (!chord || event.key.toLowerCase() !== 'k' || event.isComposing) return
      if (!event.repeat && !openSearchRef.current()) return
      event.preventDefault()
      event.stopPropagation()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  // Ctrl+` (on macOS too, as in VS Code) shows the open project's terminal, or
  // puts it away while it has the keyboard; Ctrl+Shift+` starts another. Not
  // over a dialog or Search, which keep the keyboard.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (!event.ctrlKey || event.altKey || event.metaKey || event.code !== 'Backquote') return
      if (event.defaultPrevented || topLayerOpen()) return
      event.preventDefault()
      if (event.repeat) return
      if (event.shiftKey) newTerminalRef.current()
      else toggleTerminalRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // Ctrl+1 to Ctrl+5 (Cmd on macOS) show the project's views, Ctrl+, opens
  // Settings and Ctrl+/ lists the shortcuts. Not over a dialog or Search, which
  // keep the keyboard, nor in a terminal, whose programs use these keys.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.defaultPrevented) return
      if (event.repeat || topLayerOpen() || terminalFocused()) return
      const digit = event.shiftKey ? null : /^Digit([1-5])$/.exec(event.code)
      const done = digit
        ? showViewRef.current(VIEW_KEYS[Number(digit[1]) - 1])
        : event.key === '/' || event.key === '?'
          ? openDialogRef.current('shortcuts')
          : event.key === ',' && !event.shiftKey && openDialogRef.current('settings')
      if (done) event.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // Reflect the active project in the OS window title so users running one
  // instance per project can tell them apart in the taskbar / Alt-Tab. The
  // project name leads so it stays visible when the title is truncated.
  useEffect(() => {
    const base = 'Fabricator'
    const title = active?.name ? `${active.name} — ${base}` : base
    void getCurrentWindow().setTitle(title)
  }, [active?.name])

  // Debounce-persist chat transcripts whenever they change (after streaming settles).
  // Only projects whose message array changed reference (i.e. actually mutated) are
  // written — untouched hydrated projects keep the same reference and are skipped.
  useEffect(() => {
    const t = setTimeout(() => {
      for (const projectId of hydratedRef.current) {
        const msgs = chatsRef.current[projectId]
        if (!msgs) continue
        if (savedChatsRef.current[projectId] === msgs) continue
        savedChatsRef.current[projectId] = msgs
        void saveChat(projectId)
      }
    }, 600)
    return () => clearTimeout(t)
  }, [chats, saveChat])

  useEffect(() => {
    void window.api.getVersions().then(setVersions)
    void refreshProjects()
  }, [refreshProjects])

  // When a Fabricator validation tool wants to show the running app, make sure
  // the preview pane is actually on screen AND has a deploy URL to load:
  //  • switch to the build view (the preview only mounts there) and, if chat is
  //    focused (preview collapsed to 0×0), drop the focus so it gets real bounds;
  //  • refresh project state from the store. A tool-initiated deploy updates the
  //    Rust store mid-turn but not React state, so without this the first-ever
  //    deploy+validate turn would have `lastDeploy.url` still undefined and the
  //    native webview would never be created for the agent to navigate/screenshot.
  useEffect(() => {
    return window.api.preview.onAgentPreview(() => {
      setViewMode('build')
      setFocusPane((f) => (f === 'chat' ? null : f))
      void refreshProjects()
    })
  }, [refreshProjects])

  // Lazy-mount the Advisor view the first time it's opened. After that it stays
  // mounted (hidden when another tab is active) so an in-flight review keeps its
  // live feed/timer/results instead of resetting on every tab switch.
  useEffect(() => {
    if (viewMode === 'advisor') setAdvisorMounted(true)
  }, [viewMode])

  /** The project being opened to show its Kaizen, rather than its Build view. */
  const openAtKaizenRef = useRef<string | null>(null)
  // Re-gate per project: opening a *different* project resets to the Build view,
  // unmounts Advisor until its tab is opened again (so the opt-in stale auto-run
  // never fires for a project whose Advisor tab the user hasn't visited), and
  // dismisses the launcher overlay. Keyed on active.id, so re-opening the project
  // that's already active (no id change) preserves whatever view it was left on.
  useEffect(() => {
    setViewMode(active && openAtKaizenRef.current === active.id ? 'kaizen' : 'build')
    openAtKaizenRef.current = null
    setAdvisorMounted(false)
    setAdvisorOpen(null)
    setShowHome(false)
  }, [active?.id])

  async function selectProject(p: StudioProject): Promise<void> {
    if (removingIds.has(p.id)) {
      toast.info(t('project.beingRemoved', { name: p.name }))
      return
    }
    setNotice(null)
    setGallery(null)
    setAskScreen(null)
    // Re-opening the project that's already active just closes the launcher and
    // returns to it exactly as it was left — nothing is torn down or reloaded.
    if (p.id === active?.id) {
      setShowHome(false)
      return
    }
    try {
      // Refused while another Fabricator window has the project open.
      const next = await window.api.projects.setActive(p.id)
      remindUnpublished()
      setProjects(next)
    } catch (reason) {
      // Its Rayfin update from Home doesn't wait for another time it opens.
      if (pendingRayfinUpdateRef.current === p.id) pendingRayfinUpdateRef.current = null
      toast.error(errorMessage(reason, t('project.openFailed', { name: p.name })))
    }
  }

  /** Ask your apps' "Open in Fabricator". */
  function openFromAsk(projectId: string): void {
    const project = projects?.projects.find((p) => p.id === projectId)
    if (project) void selectProject(project)
    else toast.error(t('project.gone'))
  }

  /**
   * Ask your apps' Fix: open the app with a chat message, ready to send, that
   * turns on the setting its published app needs to accept Fabricator's sign-in.
   */
  function fixForAsk(projectId: string): void {
    const project = projects?.projects.find((p) => p.id === projectId)
    if (!project) {
      toast.error(t('project.gone'))
      return
    }
    setViewMode('build')
    setChatOutbound({
      id: `ask-fix-${Date.now()}`,
      projectId,
      display: translator('ask')('fix.display'),
      prompt: ASK_FIX_PROMPT,
      stage: true
    })
    void selectProject(project)
  }

  /** Home's "Update": open the project, and hand its Rayfin update to Copilot. */
  function updateRayfinFromHome(p: StudioProject): void {
    if (p.id === activeIdRef.current && versionInfo && rayfinVerForRef.current === p.id) {
      setNotice(null)
      setGallery(null)
      setAskScreen(null)
      setShowHome(false)
      if (!requestRayfinUpdate(versionInfo)) {
        toast.info(t('rayfin.noUpdate', { name: p.name }))
      }
      return
    }
    if (!removingIds.has(p.id)) pendingRayfinUpdateRef.current = p.id
    void selectProject(p)
  }

  /** Pin a project to the top of Home's recent projects, or unpin it. */
  async function pinProject(p: StudioProject, pinned: boolean): Promise<void> {
    try {
      setProjects(await window.api.projects.setPinned(p.id, pinned))
    } catch (reason) {
      toast.error(
        errorMessage(
          reason,
          pinned
            ? t('project.pinFailed', { name: p.name })
            : t('project.unpinFailed', { name: p.name })
        )
      )
    }
  }

  /** Show a project's folder in the file manager. */
  async function revealProject(p: StudioProject): Promise<void> {
    try {
      await window.api.projects.reveal(p.id)
    } catch (reason) {
      toast.error(errorMessage(reason, t('project.revealFailed', { name: p.name })))
    }
  }

  // Show the projects launcher over the current project WITHOUT closing it, so any
  // background work (a running chat turn, an Advisor review) keeps going. The active
  // project is only closed when a different one is opened from the launcher.
  function goHome(): void {
    setNotice(null)
    setGallery(null)
    setAskScreen(null)
    remindUnpublished()
    setShowHome(true)
  }

  async function openExisting(): Promise<void> {
    setNotice(null)
    setOpening(true)
    try {
      const path = await window.api.projects.pickFolder()
      if (!path) return
      const result = await window.api.projects.open(path)
      if ('choices' in result) {
        setSource(result.choices)
        return
      }
      if (!result.ok) {
        setNotice(result.error ?? t('project.openFolderFailed'))
        return
      }
      await refreshProjects()
      showProjectScreen()
    } catch (reason) {
      setNotice(errorMessage(reason, t('project.openFolderFailed')))
    } finally {
      setOpening(false)
    }
  }

  function openedApp(): void {
    void refreshProjects()
    setSource(null)
    showProjectScreen()
  }

  function addedApps(count: number): void {
    void refreshProjects()
    setSource(null)
    setTeamMap(null)
    setGallery(null)
    setAskScreen(null)
    setShowHome(true)
    const message = translator('home')('appPicker.added', { count })
    if (!announce(message)) toast.success(message)
  }

  /** Pick a `.fabricator` file someone exported, to import it. */
  async function importProject(): Promise<void> {
    setNotice(null)
    try {
      const path = await window.api.projects.pickImport()
      if (path) queueImports([path])
    } catch (reason) {
      setNotice(errorMessage(reason, t('project.openFileFailed')))
    }
  }

  /** A project was imported and is open now: show it. */
  async function showImported(project: StudioProject): Promise<void> {
    setGallery(null)
    setAskScreen(null)
    await refreshProjects()
    toast.success(t('project.importedWhere', { path: displayPath(project.path) }), {
      title: t('project.imported', { name: project.name })
    })
  }

  async function changeWorkspaceRoot(): Promise<void> {
    setProjects(await window.api.projects.pickWorkspaceRoot())
  }

  async function removeFromList(p: StudioProject): Promise<void> {
    setProjects(await window.api.projects.remove(p.id, false))
    terminalStore.forget(p.id)
  }

  /** Open Manage project, unless the project is on its way out. */
  function manageProject(p: StudioProject): void {
    if (removingIds.has(p.id)) return
    setManagingProject(p)
  }

  /** Open Export project, unless the project is on its way out. */
  function exportProject(p: StudioProject): void {
    if (removingIds.has(p.id) || p.team || p.missing) return
    setExporting(p)
  }

  /**
   * Remove a project in the background, so you can keep working (and remove
   * others) meanwhile. An open project closes first: its files are going.
   */
  async function removeProject(p: StudioProject, choice: RemovalChoice): Promise<void> {
    await closeIfOpen(p.id)
    removals.start(p, choice)
  }

  /** Try a stopped removal again. Its project may have been opened since, so it closes first too. */
  async function retryRemoval(projectId: string): Promise<void> {
    await closeIfOpen(projectId)
    removals.retry(projectId)
  }

  async function closeIfOpen(projectId: string): Promise<void> {
    if (activeIdRef.current !== projectId) return
    try {
      setProjects(await window.api.projects.setActive(null))
    } catch {
      // Removing it closes it anyway.
    }
  }

  /**
   * Point a recent project at a folder the user picks. Returns an error to show
   * in Manage project, or null when the folder was saved or the picker was cancelled.
   */
  async function changeProjectFolder(p: StudioProject): Promise<string | null> {
    let picked: string | null
    try {
      picked = await window.api.projects.pickFolder()
    } catch (reason) {
      return errorMessage(reason, t('project.relocatePickFailed'))
    }
    if (!picked) return null
    let updated: StudioProject
    try {
      const result = await window.api.projects.relocate(p.id, picked)
      if (!result.ok || !result.project) return result.error ?? t('project.relocateFailed')
      updated = result.project
    } catch (reason) {
      return errorMessage(reason, t('project.relocateFailed'))
    }
    setManagingProject(updated)
    if (updated.path !== p.path) {
      // The core stopped what ran in the old folder. Its live preview stops too,
      // and an open project closes, so it opens again from the new folder.
      stopDevServer(p.id)
      terminalStore.forget(p.id)
      await closeIfOpen(p.id)
    }
    try {
      const next = await window.api.projects.state()
      setProjects(next)
      const listed = next.projects.find((item) => item.id === updated.id)
      if (listed) setManagingProject(listed)
    } catch (reason) {
      toast.error(errorMessage(reason, t('project.relocateListStale')))
    }
    return null
  }

  async function renameProject(p: StudioProject, name: string): Promise<string | null> {
    try {
      const result = await window.api.projects.rename(p.id, name)
      if (!result.ok) return result.error ?? t('project.renameFailed')
      await refreshProjects()
      return null
    } catch (error) {
      return error instanceof Error && error.message
        ? error.message
        : t('project.renameFailedRetry')
    }
  }

  async function signOut(): Promise<void> {
    if (authActionRef.current || deployingIdRef.current) return
    authActionRef.current = true
    setSigningOut(true)
    try {
      const result = await window.api.auth.logoutRayfin()
      if (!mountedRef.current) return
      if (!result.ok) {
        throw new Error(authErrorMessage(result.error, t('auth.fabricSignOutFailed')))
      }
      // Stay in the workbench (and keep unsent drafts): only Fabric changed.
      await refreshAuthWithFeedback()
    } catch (reason) {
      if (!mountedRef.current) return
      toast.error(authErrorMessage(reason, t('auth.fabricSignOutFailed')), {
        title: t('auth.signOutFailedTitle')
      })
      await refreshAuthWithFeedback()
    } finally {
      authActionRef.current = false
      if (mountedRef.current) setSigningOut(false)
    }
  }

  async function signIn(): Promise<void> {
    if (authActionRef.current || deployingIdRef.current) return
    authActionRef.current = true
    setSigningIn(true)
    try {
      const res = await window.api.auth.loginRayfin()
      if (!mountedRef.current) return
      if (!res.ok) {
        throw new Error(authErrorMessage(res.error, t('auth.fabricSignInFailed')))
      }
      await onAuthChanged()
    } catch (reason) {
      if (!mountedRef.current) return
      toast.error(authErrorMessage(reason, t('auth.fabricSignInFailed')), {
        title: t('auth.signInFailedTitle')
      })
    } finally {
      authActionRef.current = false
      if (mountedRef.current) setSigningIn(false)
    }
  }

  function openAuthRefresh(project: StudioProject): void {
    setAuthRefreshTarget({
      projectId: project.id,
      name: project.name,
      tenant: auth.rayfin.tenant
    })
    setAuthRefreshError(null)
    setAuthRefreshLog([])
  }

  async function refreshFabricAuthentication(): Promise<void> {
    const target = authRefreshTarget
    if (!target) return
    if (authActionRef.current || deployingIdRef.current) {
      setAuthRefreshError(t('authRefresh.busy'))
      return
    }
    authActionRef.current = true
    authRefreshProjectRef.current = target.projectId
    setRefreshingAuth(true)
    setAuthRefreshError(null)
    try {
      const result = await window.api.auth.refreshRayfin(target.projectId, target.tenant)
      if (!mountedRef.current) return
      if (!result.ok) {
        throw new Error(authErrorMessage(result.error, t('authRefresh.failed')))
      }
      await onAuthChanged()
      if (!mountedRef.current) return
      setAuthRefreshTarget(null)
      toast.info(t('authRefresh.verified'), { title: t('authRefresh.verifiedTitle') })
    } catch (reason) {
      if (!mountedRef.current) return
      setAuthRefreshError(authErrorMessage(reason, t('authRefresh.failed')))
      await refreshAuthWithFeedback()
    } finally {
      authActionRef.current = false
      if (mountedRef.current) setRefreshingAuth(false)
    }
  }

  // Open a prefilled GitHub issue (app + system info) in the browser so bug
  // reports arrive with the version/environment details already filled in. A
  // diagnostics bundle is exported first (best-effort) and referenced in the
  // body; export failures never block the report. See ./reportIssue.
  async function reportIssue(): Promise<void> {
    const bundlePath = await runReportIssue(window.api, versions)
    if (bundlePath) {
      toast.info(t('diagnostics.savedForReport'), { title: t('diagnostics.exportedTitle') })
    }
  }

  // Write the diagnostics file and reveal it, without opening a bug report.
  // Offered by Help when the user needs the file itself.
  async function exportDiagnostics(): Promise<void> {
    try {
      await window.api.diagnostics.export()
      toast.info(t('diagnostics.saved'), { title: t('diagnostics.exportedTitle') })
    } catch (reason) {
      toast.error(authErrorMessage(reason, t('diagnostics.writeFailed')), {
        title: t('diagnostics.exportFailedTitle')
      })
    }
  }

  const fabricAuthBusy =
    signingIn || signingOut || refreshingAuth || Object.values(deploys).some((d) => d.running)
  /** Fabric sign-in runs a project's Rayfin CLI, so it waits until there's a project. */
  const canSignInToFabric = listedProjects.some((p) => !p.missing)

  /** Help runs on Copilot, or signed out of it, on a model of the user's own. */
  const helpAvailable =
    auth.copilot.signedIn || Boolean(auth.copilot.ownModels) || Boolean(auth.copilot.checking)

  // Open Help. The assistant needs Copilot or a model of the user's own, and
  // being signed out is exactly the kind of problem someone opens Help about —
  // so instead of a dead end, show the static version of the same offer.
  // `checking` means the background check hasn't finished: assume it will work
  // rather than pre-empting with a dialog. `question` is asked straight away,
  // as when a failed deploy offers to find out why.
  function openHelp(question?: string): void {
    setShowSearch(false)
    if (!helpAvailable) setShowHelpOffline(true)
    else {
      setHelpQuestion(question ?? null)
      setHelpContinues(false)
      setShowHelp(true)
    }
  }

  function toggleHelp(): void {
    if (showHelp) setShowHelp(false)
    else if (showHelpOffline) setShowHelpOffline(false)
    else openHelp()
  }
  const toggleHelpRef = useRef(toggleHelp)
  toggleHelpRef.current = toggleHelp

  /** The terminal opens on the project's own screen, not under Help or a full-screen flow. */
  const terminalBlocked =
    showCreate || showClone || signingOut || showHelp || showHelpOffline
  /** Back to the open project's own screen, from Home or an overview, for its terminal. */
  function showProjectScreen(): void {
    setShowHome(false)
    setTeamMap(null)
    setGallery(null)
    setAskScreen(null)
  }
  /**
   * Show the open project's shells, or move the keyboard into them, or put the
   * terminal away when a shell has it. From the app's Output, it goes to a shell.
   */
  function toggleTerminal(): void {
    const id = activeIdRef.current
    if (!id || terminalBlocked) return
    const terminals = projectTerminals(terminalStore.getState(), id)
    if (terminals.open && !terminals.output && terminalFocused() && onProjectScreen) {
      terminalStore.close(id)
      return
    }
    showProjectScreen()
    terminalStore.open(id)
  }
  /** Start another terminal in the open project. */
  function newTerminal(): void {
    const id = activeIdRef.current
    if (!id || terminalBlocked) return
    showProjectScreen()
    terminalStore.add(id)
  }
  /** Show one of the open project's views, from wherever it's in the background. False when it can't. */
  function showView(view: ProjectView): boolean {
    if (!active || depsReadyId !== active.id || terminalBlocked) return false
    if (view === 'kaizen' && !kaizenOffered) return false
    showProjectScreen()
    setViewMode(view)
    if (view === 'build') {
      setFocusPane((pane) => (pane === 'preview' ? null : pane))
      setFocusChat((n) => n + 1)
    }
    return true
  }
  const showViewRef = useRef(showView)
  showViewRef.current = showView
  function openDialog(dialog: 'settings' | 'shortcuts'): boolean {
    if (signingOut || showHelp || (dialog === 'settings' && !settings)) return false
    if (dialog === 'settings') setShowSettings(true)
    else setShowShortcuts(true)
    return true
  }
  const openDialogRef = useRef(openDialog)
  openDialogRef.current = openDialog
  const toggleTerminalRef = useRef(toggleTerminal)
  toggleTerminalRef.current = toggleTerminal
  const newTerminalRef = useRef(newTerminal)
  newTerminalRef.current = newTerminal

  /** Search opens over the workbench, but not over a dialog, Help or a full-screen flow. */
  const searchBlocked = showCreate || showClone || signingOut
  function openSearch(): boolean {
    if (
      showSearch ||
      searchBlocked ||
      showHelp ||
      showHelpOffline ||
      document.querySelector('.modal-backdrop')
    ) {
      return false
    }
    setShowSearch(true)
    return true
  }
  const openSearchRef = useRef(openSearch)
  openSearchRef.current = openSearch

  // Carry on Search's conversation in the full-screen Help, even mid-answer.
  function openHelpFromSearch(): void {
    setShowSearch(false)
    setHelpQuestion(null)
    setHelpContinues(true)
    setShowHelp(true)
  }

  // Run an action the Help assistant offered. Each one maps to something the
  // user could already do from the UI, so Help is a shortcut, never a new
  // capability. Anything unrecognised is ignored rather than guessed at.
  //
  // Actions that move you somewhere in Fabricator close the overlay, because
  // that is where you need to look. Actions that open a browser or a file
  // manager leave it open, so you can come straight back and say it didn't
  // work. Either way the conversation is kept.
  function runHelpAction(action: HelpAction): void {
    switch (action.id) {
      case 'open-docs':
        if (action.url) void window.api.openExternal(action.url)
        break
      case 'open-logs':
        void window.api.openLogs()
        break
      case 'export-diagnostics':
        void exportDiagnostics()
        break
      case 'report-issue':
        void reportIssue()
        break
      case 'open-project': {
        const target = projects?.projects.find((p) => p.id === action.target)
        if (!target) break
        setShowHelp(false)
        void selectProject(target)
        break
      }
      case 'open-home':
        setShowHelp(false)
        goHome()
        break
      case 'share-app':
        // DeploymentsControl owns the share dialog and opens it for this
        // request once it's on screen, then reports it handled. It is only
        // mounted for personal projects, which is why Help never offers this
        // for a team app (see PERSONAL_ONLY in the Help tools).
        if (!active || active.team) break
        setShowHelp(false)
        setShowHome(false)
        setTeamMap(null)
        setShareRequest({ projectId: active.id, nonce: Date.now() })
        break
      case 'open-team-access': {
        // A team app has no Share: an owner grants access to the whole
        // workspace under App access in the overview.
        const workspaceId = active?.team?.workspaceId
        if (!workspaceId) break
        setShowHelp(false)
        setShowHome(false)
        openTeamMap(workspaceId, 'project', active?.team?.folder, true)
        break
      }
      case 'open-advisor':
        setShowHelp(false)
        setShowHome(false)
        setViewMode('advisor')
        break
      case 'open-code':
        setShowHelp(false)
        setShowHome(false)
        setViewMode('code')
        break
      case 'run-doctor':
        setShowHelp(false)
        onReviewSetup()
        break
      case 'refresh-fabric-auth':
      case 'sign-in-copilot':
      case 'open-accounts':
        setShowHelp(false)
        setShowAccounts(true)
        break
      case 'open-settings':
        setShowHelp(false)
        setShowSettings(true)
        break
    }
  }

  // Submit the bug report the Help assistant wrote. Nothing is sent from here:
  // GitHub opens prefilled so the user reviews and submits it themselves.
  function reportHelpIssue(issue: HelpIssueDraft): void {
    setShowHelp(false)
    void (async () => {
      const bundlePath = await runReportIssue(window.api, versions, navigator.userAgent, issue)
      if (bundlePath) {
        toast.info(t('diagnostics.savedForReport'), { title: t('diagnostics.exportedTitle') })
      }
    })()
  }

  /** Identifies the attention bar's problems, so dismissing it lasts until they change. */
  const attentionKey = attention
    ? JSON.stringify([attention.tools, attention.signIns, attention.error ?? ''])
    : null
  /** The active project's own screen — not the launcher or a fullscreen flow. */
  const onProjectScreen =
    Boolean(active) &&
    !showHome &&
    !showCreate &&
    !showClone &&
    !teamMap &&
    !gallery &&
    !askScreen
  // The active team app's status, with the run deploying it from the workspace
  // activity until its own status catches up (that's read right after a save).
  const activeTeamStatus = active?.team
    ? withActivity(teamWork.status(active.id), teamRuns, active.team.folder)
    : undefined
  /** Tabs and deploys unlock with the project's dependencies, like the pane below. */
  const projectToolsReady = onProjectScreen && depsReadyId === active?.id

  // ── What Copilot is up to, in every project's chat ────────────────────────
  // Turns take minutes, and carry on while the user is in another view, project
  // or app. Wherever they are, the app says when one waits for them or ends.
  /** The project whose chat is on screen. */
  const chatOnScreen =
    active && projectToolsReady && viewMode === 'build' && focusPane !== 'preview' && !showHelp
      ? active.id
      : null
  /** Home, whose project rows say what Copilot does in each. */
  const homeOnScreen =
    (showHome || !active) && !teamMap && !gallery && !askScreen && !showCreate && !showClone
  /** The toast with each project's latest chat news, up until the chat is seen or it's out of date. */
  const newsToastsRef = useRef(new Map<string, { id: number; news: ChatNews }>())
  const activity = useChatActivity(chats, chatOnScreen, (projectId: string, news: ChatNews) => {
    requestAttention()
    const project = projects?.projects.find((p) => p.id === projectId)
    if (!project || projectId === chatOnScreen) return
    // A full-screen flow, such as New project, keeps what's typed in it.
    const action =
      showCreate || showClone
        ? undefined
        : { label: t('chatNews.open'), run: () => openChatRef.current(projectId) }
    const { name } = project
    const told = newsToastsRef.current.get(projectId)
    if (told) toast.dismiss(told.id)
    const id =
      news === 'waiting'
        ? toast.info(t('chatNews.waiting'), {
            title: t('chatNews.waitingTitle', { name }),
            duration: homeOnScreen ? undefined : 0,
            action,
            record: false
          })
        : news === 'done'
          ? toast.success(t('chatNews.done'), {
              title: t('chatNews.doneTitle', { name }),
              action,
              record: false
            })
          : toast.error(t('chatNews.failed'), {
              title: t('chatNews.failedTitle', { name }),
              action,
              record: false
            })
    newsToastsRef.current.set(projectId, { id, news })
  })
  useEffect(() => {
    for (const [projectId, { id, news }] of newsToastsRef.current) {
      // How a turn ended is in `activity` a render after its news.
      const now = activity[projectId] ?? (news === 'waiting' ? undefined : news)
      if (projectId !== chatOnScreen && now === news) continue
      toast.dismiss(id)
      newsToastsRef.current.delete(projectId)
    }
  }, [activity, chatOnScreen, toast])
  useEffect(() => {
    if (!homeOnScreen) return
    for (const [projectId, { id, news }] of newsToastsRef.current) {
      if (news !== 'waiting') continue
      toast.dismiss(id)
      newsToastsRef.current.delete(projectId)
    }
  }, [homeOnScreen, toast])
  /** Show a project's chat, opening the project if another is open. */
  function openChat(projectId: string): void {
    const project = projects?.projects.find((p) => p.id === projectId)
    if (!project) return
    setShowHelp(false)
    setFocusPane((pane) => (pane === 'preview' ? null : pane))
    setTeamMap(null)
    if (projectId === active?.id) {
      showProjectScreen()
      setViewMode('build')
    } else {
      void selectProject(project)
    }
  }
  const openChatRef = useRef(openChat)
  // A notice shows over a pipeline that's being edited.
  openChatRef.current = (projectId) => leavePipelines(() => openChat(projectId))

  // ── Kaizen ──────────────────────────────────────────────────────────────
  /** Show a project's Kaizen, opening the project if another is open. */
  function openKaizen(projectId: string): void {
    const project = projects?.projects.find((p) => p.id === projectId)
    if (!project) return
    setShowHelp(false)
    setTeamMap(null)
    if (projectId === active?.id) {
      showProjectScreen()
      setViewMode('kaizen')
    } else {
      openAtKaizenRef.current = projectId
      void selectProject(project)
    }
  }
  const openKaizenRef = useRef(openKaizen)
  openKaizenRef.current = (projectId) => leavePipelines(() => openKaizen(projectId))
  const kaizenOnScreen = onProjectScreen && viewMode === 'kaizen'
  const kaizen = useKaizen(active, {
    enabled: kaizenEnabled,
    visible: kaizenOnScreen,
    refreshKey: gitRefresh,
    onNews: (projectId, run) => {
      const project = projects?.projects.find((p) => p.id === projectId)
      if (!project || run.added === 0) return
      requestAttention()
      if (kaizenOnScreen && projectId === active?.id) return
      toast.info(kaizenText('news.added', { count: run.added }), {
        title: kaizenText('news.title', { name: project.name }),
        // Someone in another app finds it when they're back.
        duration: document.hasFocus() ? undefined : 0,
        // A full-screen flow, such as New project, keeps what's typed in it.
        action:
          showCreate || showClone
            ? undefined
            : { label: kaizenText('news.show'), run: () => openKaizenRef.current(projectId) },
        record: false
      })
    }
  })
  /** Send what Kaizen asks for to the open project's chat. */
  const sendKaizenToChat = (handOff: KaizenHandOff): void => {
    if (!active) return
    setViewMode('build')
    setFocusPane(null)
    setChatOutbound({ id: `kaizen-${Date.now()}`, projectId: active.id, ...handOff })
  }

  // ── The open app's local backend ──────────────────────────────────────────
  // A personal app runs on its local backend (rayfin-local) from the moment it
  // opens, and it stays up between turns: its own Vite takes Copilot's edits as
  // they come, and the backend rebuilds the data model and functions as they
  // change. The one you came from keeps running too; the supervisor stops older
  // ones. Team apps run on theirs like any app. An app it can't run falls back
  // to its backend in Fabric (its published app, or a team app's deployment),
  // through a live preview of its own.
  const activeId = active?.id
  const localId = active ? active.id : null
  const local = useLocalBackend(localId)
  const localRef = useRef(local)
  localRef.current = local
  const localStatus = local.status
  const localActive = isLocalBackendActive(localStatus)
  /** The open app has a backend in Fabric its preview could use instead. */
  const activeFabricBackend = hasFabricBackend(active)
  const activeTeamApp = Boolean(active?.team)
  /** Why this computer can't run the open app, when its preview has a backend in Fabric to use instead. */
  const fallbackNow =
    localId && activeFabricBackend
      ? localFallbackReason(localStatus, { team: activeTeamApp })
      : null
  const fallbackCode = localId && activeFabricBackend ? localFallbackCode(localStatus) : null
  /** The same reason in English, for the journal. */
  const fallbackLogged =
    fallbackCode && fallbackNow
      ? localFallbackReason(localStatus, { team: activeTeamApp, english: true })
      : null
  const activeFallback = localId ? (fallbacks[localId] ?? fallbackNow) : null
  /** The open app runs on its local backend. */
  const runsLocally = Boolean(localId) && !activeFallback
  /** Fallbacks already journaled (and counted), once per app and session. */
  const reportedFallbacksRef = useRef(new Set<string>())
  useEffect(() => {
    if (!localId) return
    if (fallbackNow) {
      setFallbacks((all) =>
        all[localId] === fallbackNow ? all : { ...all, [localId]: fallbackNow }
      )
      if (fallbackCode && !reportedFallbacksRef.current.has(localId)) {
        reportedFallbacksRef.current.add(localId)
        void window.api.local
          .reportFallback(localId, fallbackCode, fallbackLogged ?? fallbackNow)
          .catch(() => {})
      }
      return
    }
    // It runs on this computer after all, or there's no backend in Fabric anymore.
    if (localStatus?.state === 'running' || !activeFabricBackend) {
      setFallbacks((all) => {
        if (!(localId in all)) return all
        const next = { ...all }
        delete next[localId]
        return next
      })
    }
  }, [localId, fallbackNow, fallbackLogged, fallbackCode, activeFabricBackend, localStatus?.state])
  // Falling back, the local backend stops: its ports go to the live preview on
  // the published backend.
  useEffect(() => {
    if (!localId || !fallbackNow || !localActive || localStoppingRef.current.has(localId)) return
    const stopping = window.api.local
      .stop(localId)
      .catch(() => {})
      .finally(() => localStoppingRef.current.delete(localId))
    localStoppingRef.current.set(localId, stopping)
  }, [localId, fallbackNow, localActive])
  // Start it once the app's packages are ready, unless it runs already or is
  // known to fall back. Opening the app again starts one that stopped on a problem.
  const depsReady = Boolean(active && depsReadyId === active.id)
  const localKnown = localStatus !== null
  const localStartedRef = useRef<string | null>(null)
  useEffect(() => {
    if (!localId) {
      localStartedRef.current = null
      return
    }
    if (!depsReady || !localKnown || localStartedRef.current === localId) return
    localStartedRef.current = localId
    if (fallbacksRef.current[localId] || fallbackNow) return
    if (!isLocalBackendActive(localBackendStore.get(localId))) void localRef.current.start()
  }, [localId, depsReady, localKnown, fallbackNow])

  // An app that falls back because of its Rayfin version is checked again once
  // its packages are another version: a Rayfin update in chat, a merge, or a
  // terminal. What the backend said stays until it starts again, so it starts,
  // to find out, while the preview stays as it is until it runs (see above).
  // Once per version, so a backend that reads the version differently doesn't
  // start over and over. Turns, publishes and opening the app read the version;
  // nothing notices a terminal's update, so it's read now and then meanwhile.
  const rejectedSdk = localId && activeFabricBackend ? fallbackSdkVersion(localStatus) : null
  const installedSdk = rayfinVerForRef.current === localId ? installedSdkVersion(rayfinVer) : null
  useEffect(() => {
    if (!localId || !rejectedSdk) return
    const timer = window.setInterval(
      () => void refreshRayfinVer(localId).catch(() => {}),
      SDK_RECHECK_MS
    )
    return () => window.clearInterval(timer)
  }, [localId, rejectedSdk, refreshRayfinVer])
  const sdkRetriedRef = useRef<string | null>(null)
  useEffect(() => {
    if (!localId || !rejectedSdk || !installedSdk || installedSdk === rejectedSdk) return
    const attempt = `${localId}@${installedSdk}`
    if (localActive || sdkRetriedRef.current === attempt) return
    sdkRetriedRef.current = attempt
    void window.api.local.start(localId).catch(() => {})
  }, [localId, rejectedSdk, installedSdk, localActive])

  // The page takes the app's code through hot updates. When the backend rebuilds
  // what the page uses (its data model, functions or services) it loads again,
  // once things settle: not while functions build, nor mid-turn, when Copilot
  // may change more (once the turn ends instead).
  const pageSeenRef = useRef<{ projectId: string; stamp: string } | null>(null)
  const reloadTimerRef = useRef<number | null>(null)
  const localRunning = localStatus?.state === 'running'
  const pageStamp =
    runsLocally && localRunning && localStatus?.functions?.state !== 'building'
      ? backendStamp(localStatus)
      : null
  useEffect(() => {
    // Not running: a page whose backend restarted loads afresh anyway (PreviewPane).
    if (!localId || !localRunning) {
      pageSeenRef.current = null
      return
    }
    if (pageStamp === null || activeChatBusy) return
    const seen = pageSeenRef.current
    pageSeenRef.current = { projectId: localId, stamp: pageStamp }
    if (!seen || seen.projectId !== localId || seen.stamp === pageStamp) return
    if (reloadTimerRef.current !== null) window.clearTimeout(reloadTimerRef.current)
    reloadTimerRef.current = window.setTimeout(() => {
      reloadTimerRef.current = null
      setLocalReload((n) => n + 1)
    }, LOCAL_RELOAD_SETTLE_MS)
  }, [localId, localRunning, pageStamp, activeChatBusy])
  useEffect(
    () => () => {
      if (reloadTimerRef.current !== null) window.clearTimeout(reloadTimerRef.current)
      reloadTimerRef.current = null
    },
    [localId]
  )

  // A data model change that would delete local data waits for the user: the
  // dialog asks once no turn runs (Copilot may change the model again), on the
  // app's own screen. Keeping the current version is remembered for that change.
  const refusal = runsLocally ? refusedSchemaLosses(localStatus) : null
  const refusalKey =
    refusal && localId
      ? `${localId}|${localStatus?.state}|${
          (localStatus?.state === 'error' ? localStatus.error?.time : localStatus?.schema?.time) ??
          localStatus?.startedAt ??
          ''
        }`
      : null
  const [schemaDialog, setSchemaDialog] = useState<{ key: string; tried: boolean } | null>(null)
  const keptSchemasRef = useRef(new Set<string>())
  useEffect(() => {
    if (
      !refusalKey ||
      activeChatBusy ||
      !onProjectScreen ||
      keptSchemasRef.current.has(refusalKey)
    ) {
      return
    }
    setSchemaDialog((open) => (open?.key === refusalKey ? open : { key: refusalKey, tried: false }))
  }, [refusalKey, activeChatBusy, onProjectScreen])
  const showSchemaDialog = Boolean(refusal && refusalKey && schemaDialog?.key === refusalKey)
  const reviewSchema = refusalKey
    ? (): void => setSchemaDialog({ key: refusalKey, tried: false })
    : undefined

  // While turns don't publish (never, for a team app), an app on its backend
  // in Fabric keeps its live preview running (see keepLocalPreview): an app its
  // local backend can't run, once that has let go of the ports.
  const activeTarget = active ? deploymentKey(active) : ''
  const activeDeploying = Boolean(activeId && deploys[activeId]?.running)
  // Search can publish the open project even while Home is in front of it.
  const {
    control: pipelines,
    dialog: pipelineDialog,
    shown: pipelinesShown,
    showRun,
    leave: leavePipelines
  } = usePipelines(
    depsReadyId === activeId && (!active?.team || pipelineProviders) ? active : null,
    (id) => {
      void refreshProjects()
      void refreshPending(id)
      if (active?.team) void teamWork.refresh(id, true)
      indexProjects([id])
      setGitRefresh((n) => n + 1)
    },
    { recent: recentDeployWorkspaces, refused: refusedWorkspaces, onSignedIn: onAuthChanged },
    { onDiagnose: () => openHelp(DEPLOY_QUESTION), onFix: fixPipelineScript },
    pipelineProviders
  )
  /** Hand a script that failed in a publish pipeline to the app's chat. */
  function fixPipelineScript(script: string, output: string): void {
    if (!active) return
    showProjectScreen()
    setViewMode('build')
    setFocusPane((pane) => (pane === 'preview' ? null : pane))
    setChatOutbound({
      id: `pipeline-fix-${Date.now()}`,
      projectId: active.id,
      display: pipe('decide.fixRequest', { script }),
      prompt: [
        `\`npm run ${script}\` failed as a step of this app's publish pipeline. The step ran in a separate copy of the app: the files git knows about, with the packages its lockfile names, and without ignored files, local settings or secrets.`,
        'Find out why it fails and fix that in the app. Then run the script to check.',
        `The end of its output:\n\n\`\`\`\n${output}\n\`\`\``
      ].join('\n\n')
    })
  }

  // ── Publish pipelines, in every project ───────────────────────────────────
  // Like a chat turn, a run goes on wherever the user is, and says when it
  // needs them or ends.
  /** Show a run, opening its project if another is open. */
  function openRun(projectId: string, run: PipelineRun): void {
    const project = projects?.projects.find((p) => p.id === projectId)
    if (!project) return
    setShowHelp(false)
    setTeamMap(null)
    showRun(projectId, run)
    if (projectId === active?.id) showProjectScreen()
    else void selectProject(project)
  }
  const openRunRef = useRef(openRun)
  openRunRef.current = (projectId, run) => leavePipelines(() => openRun(projectId, run))
  /** Bumped to load the open app's published page again (see PreviewPane's `publishedReload`). */
  const [publishedReload, setPublishedReload] = useState(0)
  /** A pipeline published a project's app to `apps`, which can include the one Fabricator shows. */
  async function publishedByPipeline(
    projectId: string,
    run: PipelineRun,
    apps: PublishTarget[]
  ): Promise<void> {
    // Which one that is can have changed with it, and Home shows it for every project.
    const now = await window.api.projects.state()
    if (!mountedRef.current) return
    setProjects(now)
    const own = now.projects.find((p) => p.id === projectId)?.workspace?.toLowerCase()
    const shown = apps.some((app) =>
      [app.workspaceId, destinationOf(app, run.destinations)?.workspace].some(
        (name) => !own || name?.toLowerCase() === own
      )
    )
    if (!shown) return
    // How an earlier publish ended doesn't say how it is now.
    setDeploys((all) => {
      const earlier = all[projectId]
      return earlier?.result && !earlier.running
        ? { ...all, [projectId]: { ...earlier, result: undefined } }
        : all
    })
    if (projectId === activeIdRef.current) setPublishedReload((n) => n + 1)
    wentLive(projectId)
  }
  /** The toast with each project's latest news of a run, until the run is on screen or goes on. */
  const runToastsRef = useRef(new Map<string, { id: number; news: RunNews }>())
  const publishActivity = usePublishActivity(
    onProjectScreen && active ? active.id : null,
    (projectId, run, news) => {
      requestAttention()
      const project = projects?.projects.find((p) => p.id === projectId)
      if (!project || projectId === pipelinesShown) return
      const told = runToastsRef.current.get(projectId)
      if (told) toast.dismiss(told.id)
      const { subject, label } = runProgress(run)
      const id = toast.show(
        news === 'published' ? 'success' : news === 'publishFailed' ? 'error' : 'info',
        [project.name, subject, label].filter(Boolean).join(' · '),
        {
          title: pipe(`news.${news}`, { name: run.plan.name }),
          duration: news === 'publishWaiting' && !homeOnScreen ? 0 : undefined,
          // A full-screen flow, such as New project, keeps what's typed in it.
          action:
            showCreate || showClone
              ? undefined
              : { label: pipe('news.open'), run: () => openRunRef.current(projectId, run) },
          record: false
        }
      )
      runToastsRef.current.set(projectId, { id, news })
    },
    (projectId, run, apps) =>
      void publishedByPipeline(projectId, run, apps).catch((reason) =>
        console.warn('Could not show what a publish pipeline published', reason)
      )
  )
  useEffect(() => {
    for (const [projectId, { id, news }] of runToastsRef.current) {
      const current = news === 'published' || publishActivity[projectId] === news
      if (current && projectId !== pipelinesShown) continue
      toast.dismiss(id)
      runToastsRef.current.delete(projectId)
    }
  }, [publishActivity, pipelinesShown, toast])
  useEffect(() => {
    if (!homeOnScreen) return
    // Home's rows say it too.
    for (const [projectId, { id, news }] of runToastsRef.current) {
      if (news !== 'publishWaiting') continue
      toast.dismiss(id)
      runToastsRef.current.delete(projectId)
    }
  }, [homeOnScreen, toast])
  const projectActivity = useMemo(
    () => mostUrgent(activity, publishActivity),
    [activity, publishActivity]
  )
  const selectingPipeline = Boolean(pipelines?.selecting)
  const pipelineManual = Boolean(pipelines?.publish || selectingPipeline)
  // A turn that ends before they're read asks for itself (see handleTurnComplete).
  pipelineProject.current = pipelineManual && pipelines?.data ? activeId : undefined
  const turnsDontPublish = manualDeploy || Boolean(pipelines?.publish) || activeTeamApp
  // While the pipelines are being read that isn't clear yet: what runs stays, but nothing starts.
  const manualForApp = turnsDontPublish || selectingPipeline
  const publishCurrent = (): void => {
    if (!active) return
    setViewMode('build')
    if (!active.team && pipelines?.publish) pipelines.publish.run()
    else void requestUserDeploy(active.id)
  }
  // Close a preview kept between turns only when turns can publish again.
  useEffect(() => {
    if (manualForApp) return
    for (const [projectId, server] of Object.entries(devServersRef.current)) {
      if (server.kept) stopDevServer(projectId)
    }
  }, [manualForApp, stopDevServer])
  // Re-run when the open app's preview comes or goes, or changes published app.
  const activePreviewTarget = activeId ? (devServers[activeId]?.target ?? '') : null
  const keepLocal = Boolean(
    settings &&
    turnsDontPublish &&
    projectToolsReady &&
    active &&
    activeFallback &&
    !localActive
  )
  useEffect(() => {
    if (!keepLocal || !activeId) {
      keptAttemptRef.current = null
      return
    }
    if (activeDeploying || isTurnRunning(activeId)) return
    void keepLocalPreview(activeId, activeTarget)
  }, [keepLocal, activeId, activeTarget, activeDeploying, activePreviewTarget, isTurnRunning, keepLocalPreview])

  // What the open app's next deploy would ship, for the deployment control:
  // checked on opening it, after anything that can change the code or what's
  // deployed (turns, deploys, restores bump gitRefresh), and on coming back to
  // the window (the code may have been edited elsewhere).
  const activeSolo = Boolean(active && !active.team)
  const activeDeployedCommit = active?.lastDeploy?.commit
  useEffect(() => {
    if (!activeId || !activeSolo || activeDeploying) return
    void refreshPending(activeId)
  }, [activeId, activeSolo, activeDeploying, activeDeployedCommit, gitRefresh, refreshPending])
  useEffect(() => {
    if (!activeId || !activeSolo) return
    const onFocus = (): void => void refreshPending(activeId)
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [activeId, activeSolo, refreshPending])
  /** The open app's deployment, by its friendly name ("Production") when it has one. */
  const activeDeploymentName = active
    ? (active.workspace ? active.deploymentNames?.[active.workspace] : undefined) || active.workspaceName || undefined
    : undefined
  // A deploy creating a new deployment is named for it, not the active one, while it runs.
  const activeRun = activeId ? deploys[activeId] : undefined
  const activeNewTarget = activeId ? newTargets[activeId] : undefined
  const deployingTo =
    activeRun?.running && activeRun.workspace && activeNewTarget?.workspace === activeRun.workspace
      ? activeNewTarget.label
      : undefined

  /** What is true right now, for Help: accounts, tools, and the open project. */
  const helpFacts = [
    ...accountFacts(auth),
    ...workbenchFacts(active, {
      projectCount: projects?.projects.length,
      team: Boolean(active?.team),
      onHome: showHome,
      previewUrl:
        active && devServers[active.id]?.status === 'running'
          ? (devServers[active.id]?.url ?? null)
          : null,
      local: runsLocally ? localStatus : null,
      view: active ? (previewViews[active.id] ?? 'local') : undefined,
      fallbackReason: activeFallback,
      deploying: Boolean(active && deploys[active.id]?.running),
      deployFailed: Boolean(active && lastDeployFailed(active, deploys[active.id]))
    })
  ]
  const helpSurface = showHome || !active || gallery || askScreen ? 'home' : 'project'

  // Search's results run what the app's own controls do. Moving to a part of the
  // open project leaves Home, a workspace overview or the gallery for it.
  function renderSearch(): JSX.Element {
    const toProject = (): void => {
      setShowHome(false)
      setTeamMap(null)
      setGallery(null)
      setAskScreen(null)
    }
    const toolsReady = Boolean(active && depsReadyId === active.id)
    const search = workbenchSearch({
      project: active,
      projects: listedProjects,
      teamWorkspaces: teamEnabled ? (projects?.teamWorkspaces ?? []) : [],
      galleryApps: searchableApps(),
      toolsReady,
      onProjectScreen,
      onHome: (showHome || !active) && !teamMap && !gallery && !askScreen,
      view: viewMode,
      deployed: Boolean(active && (active.lastDeploy?.url || active.workspace)),
      deploying: activeDeploying || selectingPipeline,
      chatBusy: activeChatBusy,
      chatEmpty: !active || (chats[active.id] ?? []).length === 0,
      pending: active && !pipelineManual ? (pending[active.id] ?? undefined) : undefined,
      pipeline: pipelines?.publish,
      autoDeploy: pipelineManual ? undefined : !manualDeploy,
      terminalOpen: shellShowing && onProjectScreen,
      inGallery: Boolean(gallery),
      askApps: askEnabled && !askScreen,
      kaizen: kaizenOffered,
      teamWorkspaceName: activeTeamWorkspace?.name,
      theme: settings?.theme ?? 'system',
      uiScale: settings?.uiScale ?? 1,
      fabricSignedIn: auth.rayfin.signedIn,
      canSignInToFabric,
      modKey: modKey(),
      deployFailed: Boolean(active && lastDeployFailed(active, deploys[active.id])),
      advisorIssues: advisor.derived.badge?.count ?? 0,
      do: {
        openProject: (project) => {
          setTeamMap(null)
          void selectProject(project)
        },
        manage: manageProject,
        openInEditor: (project) => {
          window.api.openInEditor(project.id).then(
            (res) => {
              if (!res.opened) {
                toast.info(t('editor.openedFolderInstead'))
              }
            },
            (reason) => toast.error(errorMessage(reason, t('editor.openFailed')))
          )
        },
        openWorkspace: (workspace) =>
          openTeamMap(workspace.id, active && !showHome && !teamMap ? 'project' : 'home'),
        openGalleryApp: (app, url) => {
          noteOpened(app)
          void window.api.openExternal(url)
        },
        openProjectById: (projectId) => {
          const project = projects?.projects.find((p) => p.id === projectId)
          if (!project) {
            toast.error(t('project.gone'))
            return
          }
          setTeamMap(null)
          void selectProject(project)
        },
        showView: (view) => {
          toProject()
          setViewMode(view)
        },
        showCodeTab: (tab) => {
          toProject()
          showCodeTab(tab)
        },
        showTerminal: (show) => {
          if (!active) return
          if (show) {
            toProject()
            terminalStore.open(active.id)
          } else {
            terminalStore.close(active.id)
          }
        },
        newTerminal: () => {
          if (!active) return
          toProject()
          terminalStore.add(active.id)
        },
        goHome: () => {
          setTeamMap(null)
          goHome()
        },
        newProject: () => {
          setNewAppTeamId(null)
          setShowCreate(true)
        },
        openFolder: () => void openExisting(),
        clone: () => setSource('repo'),
        importProject: () => void importProject(),
        openGallery: () => openGallery(onProjectScreen ? 'project' : 'home'),
        openAskApps: () => openAsk(onProjectScreen ? 'project' : 'home'),
        manageProject: () => {
          if (active) manageProject(active)
        },
        exportProject: () => {
          if (active) exportProject(active)
        },
        openOverview: () => {
          if (active?.team) openTeamMap(active.team.workspaceId, 'project', active.team.folder)
        },
        deploy: () => {
          toProject()
          publishCurrent()
        },
        share: () => {
          if (!active || active.team) return
          toProject()
          setShareRequest({ projectId: active.id, nonce: Date.now() })
        },
        setAutoDeploy: (on) => onSettingsChange({ deployMode: on ? 'auto' : 'manual' }),
        setTheme: (theme) => onSettingsChange({ theme }),
        setUiScale: (scale) => {
          applyUiScale(scale)
          onSettingsChange({ uiScale: scale })
        },
        openSettings: () => setShowSettings(true),
        openAccounts: () => setShowAccounts(true),
        openApiKeys: openModelProviders,
        openMcpServers: () => openMcpServers(),
        openToolMaker,
        addDataAndAi: () => {
          if (!active) return
          toProject()
          connectModelData()
        },
        newChat: () => {
          if (!active) return
          toProject()
          setViewMode('build')
          setFocusPane((pane) => (pane === 'preview' ? null : pane))
          setChatOutbound({
            id: `new-chat-${Date.now()}`,
            projectId: active.id,
            display: '',
            prompt: '',
            newChat: true
          })
        },
        showShortcuts: () => setShowShortcuts(true),
        openChatDefaults: () => setShowChatDefaults(true),
        openCustomInstructions: () => setShowCustomInstructions(true),
        refreshFabricAuth: () => {
          if (active) openAuthRefresh(active)
        },
        signInToFabric: () => void signIn(),
        openSetup: onReviewSetup,
        openHelp: () => openHelp(),
        openDocs: () => openDocs('home'),
        reportIssue: () => void reportIssue(),
        exportDiagnostics: () => void exportDiagnostics(),
        openLogs: () => void window.api.openLogs()
      }
    })
    return (
      <Spotlight
        onClose={() => setShowSearch(false)}
        {...search}
        files={
          active && toolsReady
            ? {
                projectId: active.id,
                projectName: active.name,
                load: () => window.api.projects.files.tree(active.id),
                open: (path) => {
                  toProject()
                  openFileInCode(path)
                }
              }
            : undefined
        }
        openUrl={(url) => void window.api.openExternal(url)}
        notify={(message, kind = 'success') => toast.show(kind, message)}
        help={{
          available: helpAvailable,
          context: { projectId: active?.id, facts: helpFacts, surface: helpSurface },
          onUnavailable: () => setShowHelpOffline(true),
          onOpen: openHelpFromSearch,
          onAction: (action) => {
            // As in Help: steps that open a browser or a folder leave Search open.
            if (!HELP_ACTIONS_ELSEWHERE.has(action.id)) setShowSearch(false)
            runHelpAction(action)
          },
          onReportIssue: (issue) => {
            setShowSearch(false)
            reportHelpIssue(issue)
          }
        }}
        modKey={modKey()}
      />
    )
  }

  return (
    <div className="app-shell">
      <header className="app-bar">
        <div className="app-bar-row">
          <div className="app-bar-start">
            {teamMap && !showCreate && !showClone ? (
              <BackToProject
                name={teamMap.from === 'project' && active ? active.name : undefined}
                title={
                  teamMap.from === 'project' && active
                    ? t('appBar.returnTo', { name: active.name })
                    : t('appBar.returnToProjects')
                }
                onClick={() => setTeamMap(null)}
              />
            ) : gallery && !showCreate && !showClone ? (
              <BackToProject
                name={gallery.from === 'project' && active ? active.name : undefined}
                title={
                  gallery.from === 'project' && active
                    ? t('appBar.returnTo', { name: active.name })
                    : t('appBar.returnToProjects')
                }
                onClick={() => setGallery(null)}
              />
            ) : askScreen && !showCreate && !showClone ? (
              <BackToProject
                name={askScreen.from === 'project' && active ? active.name : undefined}
                title={
                  askScreen.from === 'project' && active
                    ? t('appBar.returnTo', { name: active.name })
                    : t('appBar.returnToProjects')
                }
                onClick={closeAsk}
              />
            ) : active && onProjectScreen ? (
              <ProjectSwitcher
                project={active}
                projects={listedProjects}
                teamWorkspaces={projects?.teamWorkspaces}
                activity={projectActivity}
                onSelect={(p) => void selectProject(p)}
                onShowAll={goHome}
              />
            ) : active && showHome && !showCreate && !showClone ? (
              <BackToProject name={active.name} onClick={() => setShowHome(false)} />
            ) : null}
            {!searchBlocked && (
              <button
                type="button"
                className="app-search"
                onClick={() => setShowSearch(true)}
                aria-label={t('actions.search')}
                aria-keyshortcuts={isMac() ? 'Meta+K' : 'Control+K'}
                title={t('appBar.searchTitle', { shortcut: shortcut('K') })}
              >
                <Codicon name="search" className="app-search-ico" />
                <span className="app-search-label">{t('actions.search')}</span>
                <span className="app-search-keys" aria-hidden="true">
                  <kbd>{modKey()}</kbd>
                  <kbd>K</kbd>
                </span>
              </button>
            )}
          </div>
          <div className="app-bar-center">
            {projectToolsReady && (
              <ProjectTabs
                view={viewMode}
                onChange={setViewMode}
                advisorBadge={advisor.derived.badge}
                kaizen={
                  kaizenOffered
                    ? {
                        unseen: kaizen.state?.unseen ?? 0,
                        problem: Boolean(kaizen.state?.unseenProblem)
                      }
                    : undefined
                }
                chatActivity={active && !chatOnScreen ? activity[active.id] : undefined}
              />
            )}
          </div>
          <div className="app-bar-end">
            {active && projectToolsReady && active.team && (
              <TeamPublishControl
                project={active}
                pipelines={pipelines}
                workspaceName={activeTeamWorkspace?.name}
                status={activeTeamStatus}
                runs={teamRuns}
                syncing={teamWork.syncing(active.id)}
                onPublish={() => teamWork.publish(active.id)}
                onUpdate={() => teamWork.update(active.id)}
                onCombine={() => teamWork.combineWithCopilot(active.id, [])}
                onDiscard={() => teamWork.discard(active.id)}
                onViewLogs={(runId) => teamWork.viewLogs(active.id, runId)}
                onDiagnose={(run) => teamWork.diagnose(active.id, run)}
                onRefresh={() => void teamWork.refresh(active.id, true)}
                onOpenMap={() => openTeamMap(active.team?.workspaceId ?? '', 'project', active.team?.folder)}
              />
            )}
            {active && projectToolsReady && !active.team && (
              <DeploymentsControl
                project={active}
                pipelines={pipelines}
                running={Boolean(deploys[active.id]?.running)}
                chatBusy={activeChatBusy}
                deploy={deploys[active.id]}
                reconciling={reconciling.has(active.id)}
                pending={pending[active.id]}
                deployingTo={deployingTo}
                shareRequest={shareRequest}
                onShareRequestHandled={onShareRequestHandled}
                chooseRequest={chooseRequest}
                onChooseRequestHandled={onChooseRequestHandled}
                refused={refusedWorkspaces}
                onCreate={(name, workspaceId, workspaceName, itemName) => {
                  setViewMode('build')
                  nameNewTarget(active.id, workspaceId, name.trim() || workspaceName || '')
                  void (async () => {
                    try {
                      await window.api.deploy.setName(active.id, workspaceId, name)
                    } catch {
                      /* naming is best-effort; deploy anyway */
                    }
                    await requestUserDeploy(active.id, workspaceId, itemName)
                  })()
                }}
                onRedeploy={publishCurrent}
                onSwitch={(workspace, byId) => switchDeployment(active.id, workspace, byId)}
                onChanged={() => void refreshProjects()}
                onSignedIn={onAuthChanged}
                account={
                  auth.rayfin.signedIn
                    ? { user: auth.rayfin.user, tenant: tenantLabel(auth.rayfin.tenant, auth.az) }
                    : undefined
                }
                onManageAccounts={() => setShowAccounts(true)}
                onSignIn={() => void signIn()}
                recentWorkspaces={recentDeployWorkspaces}
                autoDeploy={{
                  on: !manualForApp,
                  onChange: (on) => onSettingsChange({ deployMode: on ? 'auto' : 'manual' })
                }}
                onDiagnose={() => openHelp(DEPLOY_QUESTION)}
                onWatch={() => {
                  setViewMode('build')
                  setFocusPane((f) => (f === 'chat' ? null : f))
                  setWatchDeploy(active.id)
                }}
                onShowChanges={openHistoryInCode}
                onOpen={() => {
                  void refreshPending(active.id)
                  pipelines?.refresh()
                }}
              />
            )}
            <div className="app-bar-global">
              <AccountMenu
                signedIn={auth.rayfin.signedIn}
                user={auth.rayfin.user}
                tenant={tenantLabel(auth.rayfin.tenant, auth.az)}
                checking={auth.rayfin.checking}
                unverified={auth.rayfin.unverified ? auth.rayfin.error : undefined}
                busy={fabricAuthBusy}
                signingIn={signingIn}
                signingOut={signingOut}
                refreshing={refreshingAuth}
                canRefresh={Boolean(active)}
                canSignIn={canSignInToFabric}
                onSignIn={() => void signIn()}
                onSignOut={() => void signOut()}
                onRefresh={() => {
                  if (active) openAuthRefresh(active)
                }}
                onOpenSettings={() => setShowSettings(true)}
              />
            </div>
          </div>
        </div>
        {attention && attentionKey !== dismissedAttention && (
          <SetupAttentionBar
            attention={attention}
            onManageAccounts={() => setShowAccounts(true)}
            onReviewSetup={onReviewSetup}
            onDismiss={() => setDismissedAttention(attentionKey)}
          />
        )}
      </header>

      {source === 'repo' ? (
        <CloneRepositoryScreen
          workspaceRoot={projects?.workspaceRoot ?? ''}
          accountsOpen={showAccounts}
          onManageAccounts={() => setShowAccounts(true)}
          onCancel={() => setSource(null)}
          onChoose={setSource}
        />
      ) : source ? (
        <AppPickerScreen
          choices={source}
          onCancel={() => setSource(null)}
          onOpened={openedApp}
          onAdded={addedApps}
        />
      ) : showCreate ? (
        <CreateProjectScreen
          onCancel={() => {
            setShowCreate(false)
            setNewAppTeamId(null)
            setNewExample(null)
          }}
          onCreated={() => {
            void (async () => {
              // Open the new app once the list has it, so the old view doesn't flash first.
              await refreshProjects().catch(() => {})
              setShowCreate(false)
              setNewAppTeamId(null)
              setNewExample(null)
              setShowHome(false)
              setGallery(null)
              setAskScreen(null)
              setViewMode('build')
            })()
          }}
          teamWorkspaces={teamEnabled ? projects?.teamWorkspaces : undefined}
          initialTeamWorkspaceId={newAppTeamId ?? undefined}
          projectsFolder={projects?.workspaceRoot}
          recentLocations={projects?.recentLocations}
          onReviewSetup={onReviewSetup}
          onTeamCreated={(result) => {
            setShowCreate(false)
            setNewAppTeamId(null)
            setNewExample(null)
            setShowHome(false)
            setGallery(null)
            setAskScreen(null)
            setViewMode('build')
            void refreshProjects()
            if (result.error) toast.error(result.error, { title: t('team.notOnGitHub') })
          }}
          initialName={newExample ? toProjectName(newExample.name) : undefined}
          initialExample={newExample?.key}
        />
      ) : (
        <div className="workbench">
          <main
            className={`content${
              activeTerminals.open && terminalState.maximized && onProjectScreen
                ? ' content--terminal-max'
                : ''
            }`}
          >
            {notice && (
              <div className="alert alert--error content-alert" role="alert">
                <span className="content-alert-text">{notice}</span>
                <button
                  type="button"
                  className="content-alert-close"
                  aria-label={t('actions.dismiss')}
                  title={t('actions.dismiss')}
                  onClick={() => setNotice(null)}
                >
                  <Codicon name="close" />
                </button>
              </div>
            )}
            {active ? (
              <ProjectDependencyGuard
                project={active}
                onSwitchProjects={goHome}
                hidden={showHome || Boolean(teamMap) || Boolean(gallery) || Boolean(askScreen)}
                onReadyChange={onDepsReadyChange}
              >
                <div
                  className={`project-pane${showHome || teamMap || gallery || askScreen ? ' project-pane--hidden' : ''}`}
                >
                  {viewMode === 'code' ? (
                    <Suspense fallback={<div className="code-empty">{t('editor.loading')}</div>}>
                      <CodeViewer
                        project={active}
                        refreshKey={gitRefresh}
                        onRequestDeploy={selectingPipeline && !active.team ? undefined : publishCurrent}
                        onSendToChat={sendHistoryToChat}
                        openRequest={codeOpen ?? undefined}
                        tabRequest={codeTab ?? undefined}
                        onSkillsChanged={() => setGitRefresh((n) => n + 1)}
                        onSecretsChanged={() => setGitRefresh((n) => n + 1)}
                        onRestored={(result) => void afterRestore(active.id, result.packagesChanged)}
                      />
                    </Suspense>
                  ) : viewMode === 'blueprint' ? (
                    <BlueprintTab
                      key={active.id}
                      project={active}
                      visible={onProjectScreen}
                      refreshKey={gitRefresh}
                      previewTrace={previewTrace?.projectId === active.id ? previewTrace : null}
                      onOpenHistory={openHistoryInCode}
                      onOpenFile={openFileInCode}
                      onOpenSecrets={openSecretsInCode}
                      onSendToChat={sendModelToChat}
                      onConnectData={connectModelData}
                      onSignedIn={onAuthChanged}
                      fabricUser={auth.rayfin.signedIn ? auth.rayfin.user : undefined}
                      teamManifest={activeTeamWorkspace?.manifest}
                      onRefreshAuth={active.team ? undefined : () => openAuthRefresh(active)}
                      onPluginsChanged={() => void refreshProjects()}
                    />
                  ) : viewMode === 'kaizen' && kaizenOffered ? (
                    <KaizenView
                      project={active}
                      kaizen={kaizen}
                      chatBusy={activeChatBusy}
                      onBuild={(suggestion) => {
                        sendKaizenToChat(buildPrompt(suggestion))
                        void kaizen.mark(suggestion.id, 'sent')
                      }}
                      onTurnOnTelemetry={() => sendKaizenToChat(telemetryPrompt())}
                      onUpdateRayfin={() => {
                        if (!versionInfo || !requestRayfinUpdate(versionInfo)) {
                          toast.info(t('rayfin.noUpdate', { name: active.name }))
                        }
                      }}
                      onPublish={publishCurrent}
                      onSignIn={() => openAuthRefresh(active)}
                      onOpenFile={openFileInCode}
                    />
                  ) : viewMode === 'build' ? (
                    <div
                      className={`panes${focusPane ? ` panes--focus-${focusPane}` : ''}${
                        resizing ? ' panes--resizing' : ''
                      }`}
                      ref={panesRef}
                      style={
                        focusPane
                          ? undefined
                          : {
                              gridTemplateColumns: `minmax(0, ${chatFrac}fr) 7px minmax(0, ${1 - chatFrac}fr)`
                            }
                      }
                    >
                      <section className="pane pane--chat">
                        <AdvisorFixContext.Provider value={advisorFixLinks}>
                          <ChatPanel
                            key={active.id}
                            project={active}
                            copilotAuth={auth.copilot}
                            onCopilotAuthChanged={onAuthChanged}
                            recentWorkspaces={appWorkspaces}
                            messages={chats[active.id] ?? []}
                            loading={chats[active.id] === undefined}
                            onChange={(updater) => setMessagesFor(active.id, updater)}
                            onTurnComplete={(result) => void handleTurnComplete(active.id, result)}
                            onTurnStart={(stopped) => prepareTurn(active.id, stopped)}
                            onPlanExecutionStart={() => void handleTurnStart(active.id, 'plan')}
                            onUndoTurn={
                              active.team ? undefined : (messageId) => undoTurn(active.id, messageId)
                            }
                            undoingId={undoing[active.id]}
                            attachments={shots[active.id] ?? []}
                            onAddAttachment={(shot) => addShot(active.id, shot)}
                            onRemoveAttachment={(path) => removeShot(active.id, path)}
                            onReplaceAttachment={(path, shot) => replaceShot(active.id, path, shot)}
                            onAttachmentsConsumed={(paths) => clearShots(active.id, paths)}
                            onClearHistory={() => {
                              unreadRef.current.delete(active.id)
                              void window.api.chat.saveHistory(active.id, [])
                            }}
                            onOptionsChanged={() => void refreshProjects()}
                            onManageKeys={openModelProviders}
                            onOpenAccounts={() => setShowAccounts(true)}
                            experiments={settings?.experiments}
                            onManageMcpServers={openMcpServers}
                            onMakeTool={openToolMaker}
                            outbound={chatOutbound?.projectId === active.id ? chatOutbound : null}
                            onOutboundConsumed={() => setChatOutbound(null)}
                            onAdvisorRerun={rerunAdvisorFix}
                            focusRequest={focusChat}
                            focused={focusPane === 'chat'}
                            onToggleFocus={() => setFocusPane((f) => (f === 'chat' ? null : 'chat'))}
                            deploying={
                              Boolean(deploys[active.id]?.running) ||
                              (Boolean(active.team) && teamWork.syncing(active.id))
                            }
                            blockSubmitWhileDeploying
                            submitBlockedTitle={active.team ? t('team.savingToGitHub') : undefined}
                            eventsManagedExternally
                            onOpenMention={openMention}
                            draft={drafts.read(active.id)}
                            onDraftChange={(value) => drafts.write(active.id, value)}
                            picks={touchUp.picks}
                            pickOn={touchUp.on}
                            onPickRemove={touchUp.remove}
                            onPickFocus={touchUp.focus}
                            onPickExit={touchUp.stop}
                            buildPickTurn={touchUp.buildTurn}
                            onPicksSent={touchUp.finishSend}
                            onPickShot={touchUp.setShot}
                          />
                        </AdvisorFixContext.Provider>
                      </section>
                      {!focusPane && (
                        <div
                          className="pane-divider"
                          role="separator"
                          tabIndex={0}
                          aria-orientation="vertical"
                          aria-label={t('divider.label')}
                          aria-valuemin={SPLIT.min * 100}
                          aria-valuemax={SPLIT.max * 100}
                          aria-valuenow={Math.round(chatFrac * 100)}
                          title={t('divider.title')}
                          onMouseDown={onDividerDown}
                          onDoubleClick={() => splitAt(0.5)}
                          onKeyDown={onDividerKey}
                        >
                          <span className="pane-divider-grip" />
                        </div>
                      )}
                      <section className="pane pane--preview">
                        <PreviewPane
                          project={active}
                          deploy={deploys[active.id]}
                          team={Boolean(active.team)}
                          localBackend={devServers[active.id]?.backend}
                          teamRun={activeTeamStatus?.run}
                          onOpenTeamMap={
                            active.team
                              ? () => openTeamMap(active.team?.workspaceId ?? '', 'project', active.team?.folder)
                              : undefined
                          }
                          onRefreshAuth={active.team ? undefined : () => openAuthRefresh(active)}
                          authBusy={fabricAuthBusy}
                          onDiagnoseDeploy={() => openHelp(DEPLOY_QUESTION)}
                          onChooseWorkspace={
                            active.team
                              ? undefined
                              : () => setChooseRequest({ projectId: active.id, nonce: Date.now() })
                          }
                          local={runsLocally ? local : undefined}
                          view={previewViews[active.id] ?? 'local'}
                          onViewChange={(view) =>
                            setPreviewViews((all) => ({ ...all, [active.id]: view }))
                          }
                          fallbackReason={activeFallback}
                          onDiagnoseLocal={() => openHelp(LOCAL_QUESTION)}
                          onOpenSetup={onReviewSetup}
                          onReviewSchema={reviewSchema}
                          onSendToChat={sendModelToChat}
                          localPreviewUrl={
                            devServers[active.id]?.status === 'running'
                              ? (devServers[active.id]?.url ?? null)
                              : null
                          }
                          manualDeploy={turnsDontPublish}
                          localReload={localReload}
                          publishedReload={publishedReload}
                          turnRunning={activeChatBusy}
                          watching={watchDeploy === active.id}
                          onWatchChange={(watching) => setWatchDeploy(watching ? active.id : null)}
                          deploymentName={deployingTo ?? activeDeploymentName}
                          focused={focusPane === 'preview'}
                          onToggleFocus={() =>
                            setFocusPane((f) => (f === 'preview' ? null : 'preview'))
                          }
                          onPreviewModeChanged={() => void refreshProjects()}
                          onPageLoad={(page) =>
                            page.loading || !page.app
                              ? thumbnailCapture.left()
                              : thumbnailCapture.appLoaded(active.id, active.thumbnailAt)
                          }
                          touchUp={touchUp}
                          onPickSurface={setPickSurface}
                          onShowBlueprint={(trace) => {
                            setPreviewTrace(trace)
                            setViewMode('blueprint')
                          }}
                          onLoadingChange={setPreviewLoading}
                          onSettle={() => setPreviewSettledId(active.id)}
                        />
                        {previewLoading && (
                          <div
                            className={`project-loading${previewLoading.fading ? ' project-loading--out' : ''}`}
                            role="status"
                            aria-label={t('loading.label')}
                          >
                            <span className="project-loading-spinner" />
                            <span className="project-loading-label">
                              {t('loading.project', { name: previewLoading.name })}
                            </span>
                          </div>
                        )}
                      </section>
                      {resizing && (
                        <div
                          className="pane-resize-overlay"
                          onMouseMove={onResizeMove}
                          onMouseUp={endResize}
                          onMouseLeave={endResize}
                        />
                      )}
                    </div>
                  ) : null}
                  {advisorMounted && (
                    <div
                      className={`advisor-host${viewMode === 'advisor' ? '' : ' advisor-host--hidden'}`}
                    >
                      <AdvisorView
                        project={active}
                        advisor={advisor}
                        chatBusy={activeChatBusy}
                        onFix={fixFindings}
                        onOpenFile={openFileInCode}
                        openRequest={advisorOpen ?? undefined}
                        onManageKeys={openModelProviders}
                      />
                    </div>
                  )}
                </div>
              </ProjectDependencyGuard>
            ) : null}
            {teamMap && mapWorkspace ? (
              <TeamMapView
                key={mapWorkspace.id}
                workspace={mapWorkspace}
                focusFolder={teamMap.folder}
                manage={teamMap.manage}
                onClose={() => setTeamMap(null)}
                onOpened={() => {
                  setTeamMap(null)
                  setNotice(null)
                  setShowHome(false)
                  void refreshProjects()
                }}
                onNewApp={(workspaceId) => {
                  setTeamMap(null)
                  setNewAppTeamId(workspaceId)
                  setShowCreate(true)
                }}
                onChanged={() => void refreshProjects()}
              />
            ) : gallery ? (
              <AppGalleryView
                onClose={closeGallery}
                recentWorkspaces={appWorkspaces}
                projects={projects?.projects}
                onUseExample={(template) => {
                  setNewExample({ key: exampleKey(template), name: template.name })
                  setNewAppTeamId(null)
                  setShowCreate(true)
                }}
                onOpenProject={(projectId) => {
                  const project = projects?.projects.find((p) => p.id === projectId)
                  if (project) void selectProject(project)
                  else toast.error(t('project.gone'))
                }}
                onNewProject={() => {
                  setGallery(null)
                  setNewAppTeamId(null)
                  setShowCreate(true)
                }}
                onSignedIn={onAuthChanged}
              />
            ) : askScreen ? (
              <AskView
                projects={projects?.projects ?? []}
                model={askModel ?? selectionOf(settings?.chatDefaults ?? {})}
                onModelChange={setAskModel}
                onOpenProject={openFromAsk}
                onFix={fixForAsk}
                onManageKeys={openModelProviders}
                onClose={closeAsk}
              />
            ) : showHome || !active ? (
              <>
                {/* Project stays mounted underneath; hide the native preview (it paints
                  above all HTML) while the launcher covers it. */}
                {active && <SuppressPreview />}
                <HomeView
                  projects={projects?.projects ?? []}
                  activeId={active?.id}
                  workspaceRoot={projects?.workspaceRoot ?? ''}
                  opening={opening}
                  onSelect={(p) => void selectProject(p)}
                  onManageProject={manageProject}
                  removals={removals.removals}
                  onRetryRemoval={(projectId) => void retryRemoval(projectId)}
                  onDismissRemoval={removals.dismiss}
                  onPinProject={(p, pinned) => void pinProject(p, pinned)}
                  onRevealProject={(p) => void revealProject(p)}
                  onOpenUrl={(url) => void window.api.openExternal(url)}
                  onUpdateRayfin={(p) => updateRayfinFromHome(p)}
                  publishing={publishingIds}
                  activity={projectActivity}
                  onNewProject={() => setShowCreate(true)}
                  onOpenExisting={openExisting}
                  onClone={() => setSource('repo')}
                  onImportProject={() => void importProject()}
                  onOpenGallery={() => openGallery('home')}
                  onAskApps={askEnabled ? () => openAsk('home') : undefined}
                  onChangeWorkspaceRoot={changeWorkspaceRoot}
                  installedApps={{
                    apps: installedApps,
                    onOpen: (key) => void window.api.apps.open(key),
                    onRemove: (key) => window.api.apps.remove(key)
                  }}
                  team={
                    teamEnabled
                      ? {
                          workspaces: projects?.teamWorkspaces ?? [],
                          onOpened: () => {
                            setNotice(null)
                            setShowHome(false)
                            void refreshProjects()
                          },
                          onNewApp: (workspaceId) => {
                            setNewAppTeamId(workspaceId)
                            setShowCreate(true)
                          },
                          onOpenMap: (workspaceId, manage) => openTeamMap(workspaceId, 'home', undefined, manage),
                          onChanged: () => void refreshProjects()
                        }
                      : undefined
                  }
                />
              </>
            ) : null}
            {active && activeTerminals.open && (
              <Suspense fallback={null}>
                <TerminalPanel
                  project={active}
                  hidden={!onProjectScreen}
                  onOpenFile={openFileInCode}
                  local={runsLocally ? local : undefined}
                />
              </Suspense>
            )}
          </main>
        </div>
      )}

      <footer className="statusbar">
        {/* The open app's facts. Spacing alone separates them; the only dot
            left is inside the git item, between the branch and its count. */}
        {active && (
          <span className="statusbar-project">
            {active.team ? (
              <span
                className="statusbar-item team-status-item"
                title={
                  activeTeamWorkspace
                    ? active.team.branch != null
                      ? t('statusBar.teamRepoBranch', {
                          repo: activeTeamWorkspace.repo,
                          branch: active.team.branch
                        })
                      : t('statusBar.teamRepoNoBranch', { repo: activeTeamWorkspace.repo })
                    : active.team.branch != null
                      ? t('statusBar.teamBranch', { branch: active.team.branch })
                      : t('statusBar.teamNoBranch')
                }
              >
                <span className="codicon codicon-organization statusbar-ico" aria-hidden="true" />
                {activeTeamWorkspace?.name ?? t('statusBar.team')}
                {active.team.branch ? ` · ${branchLabel(active.team.branch)}` : ''}
              </span>
            ) : (
              <GitControl
                projectId={active.id}
                refreshKey={gitRefresh}
                busy={activeChatBusy}
                onSynced={(packagesChanged) => void afterGitSync(active.id, packagesChanged)}
                onSendToChat={sendGitToChat}
                folderName={active.path.split(/[\\/]/).filter(Boolean).pop()}
                onReviewSetup={onReviewSetup}
              />
            )}
            <RayfinVersionControl
              info={versionInfo}
              newer={newerVersion}
              onUpdate={requestRayfinUpdate}
              publishes={!manualForApp && Boolean(active.lastDeploy?.url)}
            />
            {(active.workspaceName || active.workspace) && <WorkspaceStatus project={active} />}
          </span>
        )}
        <span className="statusbar-spacer" />

        {/* Passive readouts: what the app is, not what you can do. Kept quiet
            and grouped so they don't read as actions. */}
        <span className="statusbar-readouts">
          <StatusMenu
            value={String(settings?.uiScale ?? 1)}
            onChange={(e) => {
              const uiScale = Number(e.target.value)
              applyUiScale(uiScale)
              onSettingsChange({ uiScale })
            }}
            title={t('statusBar.zoomTitle')}
            aria-label={t('statusBar.zoom')}
          >
            {UI_SCALES.map((s) => (
              <option key={s} value={String(s)}>
                {Math.round(s * 100)}%
              </option>
            ))}
          </StatusMenu>
          <span className="statusbar-item" title={t('statusBar.version')}>
            v{versions?.app ?? '—'}
          </span>
        </span>

        {/* The actions: the open project's terminal, and Help, the support
            surface: it answers questions, links the documentation, and writes
            a bug report when the problem is ours. */}
        <span className="statusbar-actions">
          {active && (
            <button
              className={`statusbar-report statusbar-terminal${
                shellShowing && onProjectScreen ? ' statusbar-terminal--open' : ''
              }`}
              onClick={() => {
                if (shellShowing && onProjectScreen) {
                  terminalStore.close(active.id)
                } else {
                  showProjectScreen()
                  terminalStore.open(active.id)
                }
              }}
              aria-pressed={shellShowing && onProjectScreen}
              aria-keyshortcuts="Control+`"
              title={t('statusBar.terminalTitle', {
                name: active.name,
                shortcut: isMac() ? '⌃`' : `${t('keys.ctrl')}+\``
              })}
            >
              <Codicon name="terminal" className="statusbar-ico" />
              {t('statusBar.terminal')}
              {liveCount(activeTerminals) > 0 && (
                <span
                  className="statusbar-count"
                  aria-label={t('statusBar.running', { count: liveCount(activeTerminals) })}
                >
                  {liveCount(activeTerminals)}
                </span>
              )}
            </button>
          )}
          <button
            className="statusbar-report statusbar-help"
            onClick={() => openHelp()}
            title={t('statusBar.helpTitle', { shortcut: shortcut('J') })}
          >
            <Codicon name="comment-discussion" className="statusbar-ico" />
            {t('statusBar.help')}
          </button>
        </span>
      </footer>

      {showHelpOffline && (
        <HelpUnavailableModal
          onSignIn={() => {
            setShowHelpOffline(false)
            setShowAccounts(true)
          }}
          onDocs={() => openDocs('home')}
          onReportIssue={() => void reportIssue()}
          onClose={() => setShowHelpOffline(false)}
        />
      )}

      {showHelp && (
        <HelpView
          onClose={() => setShowHelp(false)}
          projectId={active?.id}
          projectName={active?.name}
          appVersion={versions?.app}
          initialQuestion={helpQuestion ?? undefined}
          continuing={helpContinues}
          facts={helpFacts}
          surface={helpSurface}
          onAction={runHelpAction}
          onReportIssue={reportHelpIssue}
        />
      )}

      {showSearch && renderSearch()}

      {showSettings && settings && (
        <SettingsModal
          settings={settings}
          versions={versions}
          onChange={onSettingsChange}
          onClose={() => setShowSettings(false)}
          onManageAccounts={() => {
            setShowSettings(false)
            setShowAccounts(true)
          }}
          onManageKeys={() => {
            setShowSettings(false)
            openModelProviders()
          }}
          onManageMcpServers={() => {
            setShowSettings(false)
            openMcpServers()
          }}
          onManageChatDefaults={() => {
            setShowSettings(false)
            setShowChatDefaults(true)
          }}
          onManageCustomInstructions={() => {
            setShowSettings(false)
            setShowCustomInstructions(true)
          }}
          onManageTrainingData={() => {
            setShowSettings(false)
            setShowTrainingData(true)
          }}
          onReviewSetup={() => {
            setShowSettings(false)
            onReviewSetup()
          }}
        />
      )}

      {showChatDefaults && settings && (
        <ChatDefaultsModal
          defaults={settings.chatDefaults}
          experiments={settings.experiments}
          onChange={(chatDefaults) => onSettingsChange({ chatDefaults })}
          onClose={() => setShowChatDefaults(false)}
          onManageKeys={() => {
            setShowChatDefaults(false)
            openModelProviders()
          }}
          onManageMcpServers={() => {
            setShowChatDefaults(false)
            openMcpServers()
          }}
        />
      )}

      {showCustomInstructions && settings && (
        <CustomInstructionsModal
          instructions={settings.customInstructions}
          onSave={(customInstructions) => onSettingsChange({ customInstructions })}
          onClose={() => setShowCustomInstructions(false)}
        />
      )}

      {showTrainingData && <TrainingDataModal onClose={() => setShowTrainingData(false)} />}

      {showShortcuts && (
        <ShortcutsModal kaizen={kaizenEnabled} onClose={() => setShowShortcuts(false)} />
      )}

      {mcpDialog && (
        <McpServersModal
          adding={mcpDialog.adding}
          making={mcpDialog.making}
          chat={
            active && onProjectScreen
              ? { projectId: active.id, plugins: active.plugins ?? [] }
              : undefined
          }
          onClose={() => setMcpDialog(null)}
          onChanged={() => void refreshProjects()}
        />
      )}

      {showAccounts && (
        <AccountsModal
          auth={auth}
          onAuthChanged={onAuthChanged}
          modelProviders={{ focus: accountsAt === 'providers' }}
          fabric={{
            busy: fabricAuthBusy,
            signingIn,
            signingOut,
            canRefresh: Boolean(active),
            canSignIn: canSignInToFabric,
            projectId: active?.id,
            onSignIn: () => void signIn(),
            onSignOut: () => void signOut(),
            onRefresh: () => {
              setShowAccounts(false)
              if (active) openAuthRefresh(active)
            }
          }}
          onReviewSetup={() => {
            setShowAccounts(false)
            onReviewSetup()
          }}
          onClose={() => setShowAccounts(false)}
        />
      )}

      {managingProject && (
        <ManageProjectModal
          project={managingProject}
          onRename={renameProject}
          onChangeFolder={changeProjectFolder}
          onRemoveFromList={(p) => void removeFromList(p)}
          onReviewRemoval={setConfirmDelete}
          onExport={exportProject}
          onClose={() => setManagingProject(null)}
          teamWorkspaces={teamEnabled ? projects?.teamWorkspaces : undefined}
          onMoveToTeam={
            teamEnabled
              ? async (p, workspaceId) => {
                  const result = await window.api.team.moveProject(workspaceId, p.id)
                  if (!result.project) return result.error ?? t('team.moveFailed')
                  setShowHome(false)
                  await refreshProjects()
                  if (result.error) toast.error(result.error, { title: t('team.notOnGitHub') })
                  else
                    toast.success(t('team.moved', { name: p.name }), {
                      title: t('team.movedTitle')
                    })
                  return null
                }
              : undefined
          }
        />
      )}

      {teamWork.overlays}
      {pipelineDialog}

      {confirmDelete && (
        <DeleteProjectModal
          project={confirmDelete}
          onConfirm={(p, choice) => void removeProject(p, choice)}
          onClose={() => setConfirmDelete(null)}
        />
      )}

      {exporting && (
        <ExportProjectModal
          project={exporting}
          busy={
            isTurnRunning(exporting.id)
              ? t('export.waitForTurn', { name: exporting.name })
              : deploys[exporting.id]?.running
                ? t('export.waitForPublish', { name: exporting.name })
                : undefined
          }
          onClose={() => setExporting(null)}
        />
      )}

      {imports[0] && (
        <ImportProjectModal
          key={imports[0]}
          path={imports[0]}
          onImported={(project) => void showImported(project)}
          onClose={() => setImports((waiting) => waiting.slice(1))}
        />
      )}

      {portPrompt && (
        <PortConflictModal
          conflict={portPrompt.conflict}
          context={portPrompt.context}
          projects={projects?.projects}
          projectPath={projects?.projects.find((p) => p.id === portPrompt.projectId)?.path}
          holderWorking={Boolean(
            portPrompt.conflict.holder && isTurnRunning(portPrompt.conflict.holder.projectId)
          )}
          busy={portPrompt.busy}
          error={portPrompt.error}
          log={portPrompt.log}
          onUsePort={() => void registerPromptPort()}
          onStop={() => void stopPromptOccupant()}
          onSkip={() => settlePortPrompt(null)}
        />
      )}

      {showSchemaDialog && active && refusal && (
        <SchemaChangeDialog
          projectName={active.name}
          losses={refusal}
          atStart={localStatus?.state === 'error'}
          published={Boolean(active.lastDeploy?.url)}
          busy={local.busy}
          error={schemaDialog?.tried ? (local.actionError?.message ?? null) : null}
          onApply={() => {
            setSchemaDialog((open) => open && { ...open, tried: true })
            void local.applySchemaChange()
          }}
          onReset={() => {
            setSchemaDialog((open) => open && { ...open, tried: true })
            void local.resetData()
          }}
          onKeep={() => {
            if (refusalKey) keptSchemasRef.current.add(refusalKey)
            setSchemaDialog(null)
          }}
        />
      )}

      {confirmDeploy && (
        <ConfirmModal
          title={t('deployGuard.title')}
          confirmLabel={t('deployGuard.getLatest')}
          busyLabel={t('deployGuard.gettingLatest')}
          busy={deployGuardBusy}
          secondaryLabel={t('deployGuard.publishAnyway')}
          cancelLabel={t('actions.cancel')}
          onConfirm={() => {
            void (async () => {
              const c = confirmDeploy
              setDeployGuardBusy(true)
              setDeployGuardError(null)
              const res = await window.api.projects.git.pull(c.projectId)
              setGitRefresh((n) => n + 1)
              setDeployGuardBusy(false)
              if (!res.ok) {
                setDeployGuardError(res.error ?? t('deployGuard.pullFailed'))
                return
              }
              setConfirmDeploy(null)
              void runDeploy(c.projectId, c.workspace, c.itemName)
            })()
          }}
          onSecondary={() => {
            const c = confirmDeploy
            setConfirmDeploy(null)
            setDeployGuardError(null)
            void runDeploy(c.projectId, c.workspace, c.itemName)
          }}
          onCancel={() => {
            setConfirmDeploy(null)
            setDeployGuardError(null)
          }}
          message={
            <>
              <p>
                <Trans
                  t={t}
                  i18nKey="deployGuard.message"
                  count={confirmDeploy.behind}
                  components={{ strong: <strong /> }}
                />
              </p>
              {deployGuardError && <p className="confirm-error">{deployGuardError}</p>}
            </>
          }
        />
      )}

      {authRefreshTarget && (
        <ConfirmModal
          title={t('authRefresh.title')}
          confirmLabel={t('authRefresh.confirm')}
          busy={refreshingAuth}
          busyLabel={t('authRefresh.busyLabel')}
          onConfirm={() => void refreshFabricAuthentication()}
          onCancel={() => setAuthRefreshTarget(null)}
          message={
            <>
              <p>
                <Trans
                  t={t}
                  i18nKey="authRefresh.message"
                  values={{ name: authRefreshTarget.name }}
                  components={{ code: <code />, strong: <strong /> }}
                />
              </p>
              <p>{t('authRefresh.shared')}</p>
              {authRefreshError && (
                <p className="confirm-error" role="alert">
                  {authRefreshError}
                </p>
              )}
              {authRefreshLog.length > 0 && (
                <pre className="deploy-log deploy-log--static" aria-label={t('authRefresh.log')}>
                  {authRefreshLog.join('')}
                </pre>
              )}
            </>
          }
        />
      )}

      {signingOut && (
        <div
          className="signout-overlay"
          role="alertdialog"
          aria-busy="true"
          aria-label={t('signOut.label')}
        >
          <SuppressPreview />
          <div className="signout-card">
            <div className="signout-mark">
              <FabricatorMark />
              <span className="signout-ring" />
            </div>
            <div className="signout-text">
              <strong>{t('signOut.title')}</strong>
              <span>{t('signOut.detail')}</span>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
