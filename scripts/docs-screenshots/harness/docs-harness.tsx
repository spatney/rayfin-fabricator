// Renders app components with sample data for screens that are hard to reach in a live
// instance (team workspaces, error dialogs, update prompts). Copied into a checkout's
// src/renderer by capture-harness.ps1; it is never part of the app build.
//
// Open /docs-harness.html?shot=<id>[&theme=light]. Every value here is sample data.
import '@vscode/codicons/dist/codicon.css'
import './assets/main.css'
import { useEffect, useState, type ReactNode } from 'react'
import ReactDOM from 'react-dom/client'
import type {
  AppSettings,
  AuthStatus,
  ByokModelInfo,
  ByokProviderStatus,
  ByokStatus,
  ChatPlanArtifact,
  CopilotModel,
  DoctorReport,
  FabricCapacitiesResult,
  FabricWorkspace,
  FileNode,
  FoundryAccess,
  FoundryDeployment,
  FoundryResource,
  GalleryApp,
  GalleryStatus,
  LocalColumn,
  LocalEntity,
  LocalIdentity,
  LocalLogEvent,
  LocalRows,
  LocalSecret,
  LocalSeed,
  LocalStatus,
  LocalStorageFolder,
  LocalUser,
  McpCheckResult,
  McpServer,
  RayfinVersionInfo,
  SecretsState,
  SkillInfo,
  StudioProject,
  SupportingFabricState,
  SupportingItemsView,
  SupportingReview,
  TeamEnvStatus,
  TeamOwnersResult,
  TeamReposResult,
  TeamResourceRequest,
  TeamSessionStatus,
  ToolStatus,
  TrainingModelStats,
  TrainingSummary,
  WorkspaceDataItem,
  WorkspaceModel
} from '@shared/ipc'
import type { KaizenMetric, KaizenState, KaizenSuggestion } from '@shared/kaizen'
import type {
  PipelineCatalog,
  PipelineIndex,
  PipelineRun,
  PipelineTask,
  PublishPipeline
} from '@shared/pipelines'
import { OverlayProvider } from './overlay'
import { ToastProvider } from './toast'
import { applyTheme } from './theme'
import { useLocalBackend } from './localBackend'
import SetupScreen from './screens/SetupScreen'
import CreateProjectScreen from './components/CreateProjectScreen'
import { HelpView } from './components/help/HelpView'
import TeamMapView from './components/team/map/TeamMapView'
import { sampleMap, sampleResources, sampleRun, sampleWorkspace } from './components/team/map/fixtures'
import TeamPublishControl from './components/team/TeamPublishControl'
import CreateTeamWorkspaceModal from './components/team/CreateTeamWorkspaceModal'
import RayfinVersionControl from './components/RayfinVersionControl'
import PortConflictModal from './components/PortConflictModal'
import PlanCard from './components/PlanCard'
import SkillsView from './components/SkillsView'
import SecretsView from './components/SecretsView'
import DeployStage from './components/DeployStage'
import PreviewPane from './components/PreviewPane'
import DeploymentsControl from './components/DeploymentsControl'
import { usePipelines } from './components/pipelines/Pipelines'
import AccountMenu from './components/AccountMenu'
import AccountsModal from './components/AccountsModal'
import SettingsModal from './components/SettingsModal'
import ChatDefaultsModal from './components/ChatDefaultsModal'
import CustomInstructionsModal from './components/CustomInstructionsModal'
import BlueprintTab from './components/blueprint/BlueprintTab'
import KaizenView from './components/kaizen/KaizenView'
import { ModelPicker } from './components/models/ModelPicker'
import { AddMenu, PluginsMenu } from './components/chat/ComposerMenus'
import { offeredPlugins } from './components/chat/plugins'
import { DataTray } from './components/chat/DataTray'
import ConnectDialog from './components/connect/ConnectDialog'
import AppGalleryView from './components/gallery/AppGalleryView'
import { SupportingReviewCard } from './components/supporting/SupportingReviewCard'
import McpServersModal from './components/mcp/McpServersModal'
import TrainingDataModal from './components/training/TrainingDataModal'
import Spotlight from './components/spotlight/Spotlight'
import { workbenchSearch } from './components/spotlight/workbenchSearch'
import type { DataSource } from './fabricData'
import type { ModelSource } from './foundryModels'
import type { ModelSelection } from './modelSelection'
import { PickTray } from './pick/PickTray'
import { readFabricatorTheme } from './pick/hostTheme'
import type { PickedElement, TouchUp } from './pick/useTouchUp'
import { ImageMarkup } from './components/chat/ImageMarkup'
import './components/chat/chat.css'
// Touch Up's agent, the one the preview injects, run in the sample app's frame.
import pickAgent from '../../../src-tauri/src/services/pick_agent.js?raw'
// Search floats over the app: the workbench screenshot is the app behind it.
import workbenchDark from '../../../website/public/screenshots/workbench.webp'
import workbenchLight from '../../../website/public/screenshots/workbench.light.webp'

const ok = <T,>(value: T) => (): Promise<T> => Promise.resolve(value)

/** The sample user's GitHub CLI: signed in on github.com and on their company's GitHub
 *  Enterprise host, contoso.ghe.com, where they can create repositories for two organizations. */
const ENTERPRISE_ACCOUNT = 'avery-chen@contoso.ghe.com'
const sampleEnterpriseGithub = {
  accounts: ok({
    ghInstalled: true,
    accounts: [
      { id: 'averychen', login: 'averychen', host: 'github.com', active: true, signedIn: true },
      {
        id: ENTERPRISE_ACCOUNT,
        login: 'avery-chen',
        host: 'contoso.ghe.com',
        active: true,
        signedIn: true
      }
    ]
  }),
  owners: (account?: string) =>
    Promise.resolve({
      ok: true,
      owners:
        account === ENTERPRISE_ACCOUNT
          ? [
              { login: 'avery-chen', isOrg: false },
              { login: 'contoso-apps', isOrg: true, canCreate: true },
              { login: 'contoso-finance', isOrg: true, canCreate: true }
            ]
          : [{ login: 'averychen', isOrg: false }]
    }),
  checkRepo: ok({ ok: true }),
  addAccount: ok({ ok: true, exitCode: null })
}

/** The sample user's MCP servers: Microsoft Learn (read-only), a chart server, and a tracker that signs in. */
const sampleMcpServers: McpServer[] = [
  {
    id: 'microsoft-learn',
    name: 'Microsoft Learn',
    transport: 'http',
    url: 'https://learn.microsoft.com/api/mcp',
    readOnly: true,
    addedAt: '2026-10-30T16:00:00Z'
  },
  {
    id: 'charts',
    name: 'Charts',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@antv/mcp-server-chart'],
    readOnly: false,
    addedAt: '2026-10-30T16:05:00Z'
  },
  {
    id: 'issue-tracker',
    name: 'Issue tracker',
    transport: 'http',
    url: 'https://mcp.example.com/mcp',
    readOnly: false,
    addedAt: '2026-10-30T16:10:00Z'
  }
]

const imageMaker: McpServer = {
  id: 'image-maker',
  name: 'Image maker',
  transport: 'stdio',
  readOnly: false,
  env: ['OPENAI_API_KEY'],
  addedAt: '2026-11-25T16:00:00Z',
  made: {
    summary: 'Makes images from a description and saves them in public/images.',
    updatedAt: '2026-11-25T16:00:00Z'
  }
}

/** What checking each sample server finds: the real servers' tools. */
const sampleMcpChecks: Record<string, McpCheckResult> = {
  'microsoft-learn': {
    status: 'connected',
    tools: ['microsoft_docs_search', 'microsoft_code_sample_search', 'microsoft_docs_fetch'].map((name) => ({ name }))
  },
  charts: {
    status: 'connected',
    tools: [
      'generate_area_chart', 'generate_bar_chart', 'generate_boxplot_chart', 'generate_column_chart',
      'generate_district_map', 'generate_dual_axes_chart', 'generate_fishbone_diagram', 'generate_flow_diagram',
      'generate_funnel_chart', 'generate_histogram_chart', 'generate_line_chart', 'generate_liquid_chart',
      'generate_mind_map', 'generate_network_graph', 'generate_organization_chart', 'generate_path_map',
      'generate_pie_chart', 'generate_pin_map', 'generate_radar_chart', 'generate_sankey_chart',
      'generate_scatter_chart', 'generate_treemap_chart', 'generate_venn_chart', 'generate_violin_chart',
      'generate_waterfall_chart', 'generate_word_cloud_chart', 'generate_spreadsheet'
    ].map((name) => ({ name }))
  },
  'issue-tracker': { status: 'needs-sign-in' }
}

/** The sample settings: the capture's theme. */
function sampleSettings(): AppSettings {
  const theme = new URLSearchParams(location.search).get('theme') === 'light' ? 'light' : 'dark'
  return { theme, experiments: { teamWorkspaces: false } }
}

/** A Copilot model for the pickers. */
const copilotModel = (
  id: string,
  name: string,
  vendor: string,
  more: Partial<CopilotModel> = {}
): CopilotModel => ({
  id,
  name,
  vendor,
  supportedReasoningEfforts: ['low', 'medium', 'high'],
  defaultReasoningEffort: 'medium',
  category: 'versatile',
  vision: true,
  ...more
})

/** A model on the user's own API key, as the pickers list it. */
const keyModel = (provider: string, providerName: string, id: string, name: string, vendor: string): CopilotModel => ({
  id: `${provider}/${id}`,
  name,
  vendor,
  supportedReasoningEfforts: ['low', 'medium', 'high'],
  defaultReasoningEffort: 'medium',
  vision: true,
  byok: { provider, providerName, ready: true }
})

/** Copilot's models in its order, then the sample user's Anthropic and OpenAI models. */
const sampleModels: CopilotModel[] = [
  copilotModel('claude-sonnet-5.5', 'Claude Sonnet 5.5', 'Anthropic', {
    supportedReasoningEfforts: ['low', 'medium', 'high', 'max'],
    contextTiers: [
      { tier: 'default', tokens: 200_000 },
      { tier: 'long_context', tokens: 1_000_000 }
    ]
  }),
  copilotModel('gpt-6.1-sol', 'GPT-6.1 Sol', 'OpenAI', {
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    contextTiers: [
      { tier: 'default', tokens: 400_000 },
      { tier: 'long_context', tokens: 1_050_000 }
    ]
  }),
  copilotModel('claude-opus-5.5', 'Claude Opus 5.5', 'Anthropic', {
    category: 'powerful',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'max'],
    defaultReasoningEffort: 'high'
  }),
  copilotModel('gpt-6-astra', 'GPT-6 Astra', 'OpenAI', { category: 'powerful' }),
  copilotModel('gemini-4-argon', 'Gemini 4 Argon', 'Google'),
  copilotModel('claude-haiku-5.5', 'Claude Haiku 5.5', 'Anthropic', { category: 'lightweight' }),
  copilotModel('gpt-6-luna', 'GPT-6 Luna', 'OpenAI', { category: 'lightweight' }),
  copilotModel('grok-4.7', 'Grok 4.7', 'xAI'),
  copilotModel('mai-code-2-flash', 'MAI Code 2 Flash', 'Microsoft', { category: 'lightweight' }),
  copilotModel('gemini-3.8-flash', 'Gemini 3.8 Flash', 'Google', { category: 'lightweight' }),
  copilotModel('gpt-6-sol', 'GPT-6 Sol', 'OpenAI'),
  copilotModel('claude-sonnet-5', 'Claude Sonnet 5', 'Anthropic'),
  keyModel('anthropic', 'Anthropic', 'claude-opus-5-5', 'Claude Opus 5.5', 'Anthropic'),
  keyModel('anthropic', 'Anthropic', 'claude-sonnet-5-5', 'Claude Sonnet 5.5', 'Anthropic'),
  keyModel('openai', 'OpenAI', 'gpt-6-astra', 'GPT-6 Astra', 'OpenAI')
]

/** Gemma 4 in Ollama on the sample user's computer, as Ollama names it. */
const ollamaGemma = keyModel('ollama', 'Ollama', 'gemma4:latest', 'gemma4:latest', 'Google')

/** A model's turns in the sample recordings: how many, finished, rated good and rated bad. */
const recorded = (
  model: string,
  [turns, finished, good, bad]: [number, number, number, number],
  local = false
): TrainingModelStats => ({ model, turns, finished, good, bad, tokens: turns * 170_000, local })

/**
 * What the sample user recorded with Collect training data: Copilot's models teaching, and
 * Gemma 4 in Ollama, the model they fine-tune.
 */
const sampleTraining: TrainingSummary = {
  turns: 412,
  contextTurns: 37,
  models: [
    recorded('claude-opus-5.5', [236, 221, 58, 7]),
    recorded('claude-sonnet-5.5', [104, 97, 21, 4]),
    recorded('gpt-6.1-sol', [45, 41, 9, 2]),
    recorded(ollamaGemma.id, [27, 19, 3, 6], true)
  ],
  bytes: 48_300_000,
  folder: 'C:\\Users\\avery\\AppData\\Roaming\\Rayfin Fabricator\\training-data',
  lastRecordedAt: new Date(Date.now() - 20 * 60_000).toISOString()
}

/** A model an Anthropic key can use, as Accounts lists it. */
const anthropicModel = (id: string, name: string, recommended: boolean, created: number): ByokModelInfo => ({
  id,
  name,
  contextWindow: id.includes('haiku') ? 200_000 : 1_000_000,
  maxOutput: 64_000,
  vision: true,
  efforts: ['low', 'medium', 'high', 'max'],
  deprecated: false,
  recommended,
  created
})

/** A provider with nothing set up yet, as Accounts lists it. */
const keyProvider = (
  id: string,
  name: string,
  description: string,
  keyUrl: string,
  keyPrefix: string
): ByokProviderStatus => ({
  id,
  name,
  description,
  keyUrl,
  keyPrefix,
  endpoint: 'fixed',
  keyNeed: 'required',
  hasKey: false,
  connected: false,
  models: [],
  enabled: []
})

/** The sample user's providers: an Anthropic key saved, nothing else set up yet. */
const sampleByok: ByokStatus = {
  supported: true,
  store: 'Windows Credential Manager',
  ownModels: true,
  providers: [
    {
      ...keyProvider(
        'anthropic',
        'Anthropic',
        'Claude models',
        'https://platform.claude.com/settings/keys',
        'sk-ant-'
      ),
      hasKey: true,
      connected: true,
      models: [
        anthropicModel('claude-opus-5-5', 'Claude Opus 5.5', true, 5),
        anthropicModel('claude-sonnet-5-5', 'Claude Sonnet 5.5', true, 4),
        anthropicModel('claude-haiku-5-5', 'Claude Haiku 5.5', true, 3),
        anthropicModel('claude-opus-5', 'Claude Opus 5', false, 2),
        anthropicModel('claude-sonnet-5', 'Claude Sonnet 5', false, 1)
      ],
      enabled: ['claude-opus-5-5', 'claude-sonnet-5-5'],
      checkedAt: new Date().toISOString()
    },
    keyProvider(
      'openai',
      'OpenAI',
      'GPT models',
      'https://platform.openai.com/settings/organization/api-keys',
      'sk-'
    ),
    keyProvider('xai', 'xAI', 'Grok models', 'https://console.x.ai/team/default/api-keys', 'xai-'),
    keyProvider(
      'google',
      'Google',
      'Gemini and Gemma models',
      'https://aistudio.google.com/apikey',
      'AIza'
    ),
    keyProvider(
      'openrouter',
      'OpenRouter',
      'Models from many makers on one key',
      'https://openrouter.ai/settings/keys',
      'sk-or-'
    ),
    {
      ...keyProvider(
        'gateway',
        'LLM gateway',
        'Models from your organization’s LLM gateway, such as LiteLLM, Portkey or Azure API Management, through an OpenAI- or Anthropic-compatible API',
        '',
        ''
      ),
      endpoint: 'gateway'
    },
    {
      ...keyProvider(
        'ollama',
        'Ollama',
        'Open models that run on this computer',
        'https://ollama.com/download',
        ''
      ),
      endpoint: 'local',
      keyNeed: 'unused',
      defaultBaseUrl: 'http://localhost:11434/v1'
    },
    {
      ...keyProvider(
        'custom',
        'OpenAI-compatible server',
        'Models from LM Studio, vLLM, LiteLLM or another server with an OpenAI-compatible API',
        '',
        ''
      ),
      endpoint: 'custom',
      keyNeed: 'optional'
    }
  ]
}
const tool = (id: string, name: string, version: string): ToolStatus => ({
  id: id as ToolStatus['id'],
  name,
  found: true,
  satisfied: true,
  version,
  installHint: '',
  autoInstallable: true,
  required: true
})

const builtIn = (id: string, title: string, description: string, category: string, active = false): SkillInfo => ({
  id,
  title,
  description,
  icon: '',
  base: false,
  active,
  category
})
const inApp = (id: string, title: string, description: string, promotable = true): SkillInfo => ({
  id,
  title,
  description,
  icon: '🧩',
  base: false,
  active: true,
  custom: true,
  ...(promotable ? { promotable: true } : {})
})

/** The Skills tab of the sample app (a Universal App project). */
const skills: SkillInfo[] = [
  { id: 'rayfin', title: 'Rayfin essentials', description: 'Core Rayfin knowledge: data models, sign-in, publishing and the CLI.', icon: '◆', base: true, active: true },
  { id: 'rayfin-functions', title: 'Rayfin Functions', description: 'Server-side functions your app can call.', icon: 'λ', base: true, active: true },
  { id: 'rayfin-connectors', title: 'Rayfin Connectors', description: 'Use existing Fabric data: lakehouses, warehouses, SQL databases, semantic models and KQL.', icon: '⇄', base: true, active: true },
  builtIn('polished-ui', 'Polished, modern UI', 'A clean, consistent look: spacing, type, color and components that match.', 'Look & feel', true),
  builtIn('buttery-animations', 'Buttery animations', 'Quick, purposeful motion that never gets in the way.', 'Look & feel'),
  builtIn('responsive-layout', 'Responsive on every screen', 'Layouts that work on phones, tablets and wide desktops.', 'Look & feel', true),
  builtIn('easy-navigation', 'Easy navigation', 'Clear menus and page titles, and links you can share.', 'Experience'),
  builtIn('clear-copy', 'Clear, friendly wording', 'Plain-language labels, buttons, messages and empty states.', 'Experience'),
  builtIn('loading-empty-states', 'Loading & empty states', 'Every screen handles loading, empty, error and success.', 'Experience'),
  builtIn('friendly-forms', 'Friendly forms & validation', 'Forms that guide people, check input early and never lose it.', 'Experience', true),
  builtIn('search-and-filter', 'Search, sort & filter', 'Find records fast in long lists, with filtering done in the query.', 'Data'),
  builtIn('data-viz', 'Beautiful charts & dashboards', 'The right chart for each question, with the key numbers first.', 'Data'),
  builtIn('accessibility', 'Accessible to everyone', 'Works with a keyboard and screen readers, with readable contrast.', 'Quality'),
  builtIn('secure-by-default', 'Secure by default', 'Per-user data rules, signed-in pages and no secrets in the browser.', 'Quality', true),
  builtIn('performance', 'Fast & snappy', 'Quick to load and smooth to use as the app grows.', 'Quality'),
  { id: 'contoso-brand', title: 'Contoso brand', description: 'Our colors, logo use and tone of voice.', icon: '🎨', base: false, active: true, custom: true, library: true },
  inApp('capability-router', 'Capability router', 'START HERE at the beginning of essentially every build request in this universal Rayfin app.'),
  inApp('data-modeling', 'Data modeling', 'Use when the app needs to store or read data: records, a database, entities, lists, or per-user data with row-level security.', false),
  inApp('authentication', 'Enabling authentication', 'Wire the existing Fabric auth into the template’s default authenticated data workflow.'),
  inApp('graphein-visuals', 'Graphein visuals', 'Use when adding a chart, graph, plot, KPI, table, or any data visualization to this app.'),
  inApp('app-design', 'App Design', 'Use when building or modifying the app layout, UI components, or making any visual design decisions.'),
  inApp('rayfin-web-docs', 'Rayfin web documentation', 'Use before implementing or troubleshooting Rayfin-specific behavior.')
]

const secureSkill = `---
name: secure-by-default
description: "Keep the app's data and users safe by default. Use when adding sign-in, entities, permissions, sharing or admin features, or anything that reads or writes people's data. Triggers: security, secure, permissions, access control, row-level security, RLS, policy, private data, owner, sign in, authentication, authorization, secrets, API key, admin, sharing, roles"
metadata:
  author: Fabricator
  version: 1.1.0
---
# Secure by default

Assume any request can come from anyone. The browser can't enforce security; Rayfin's data rules can.

## Data access
- Give every entity explicit role rules. Start closed: grant \`@authenticated()\` access with a row-level policy, and add \`@anonymous()\` access only for data that's meant to be public.
- For per-user data, store the owner (such as \`user_id\`) and scope reads and writes with a policy like \`claims.sub.eq(item.user_id)\`.
- Hiding a button or a page isn't protection. Anything the UI prevents must also be prevented by a policy.

## Sign-in
- Pages that show or change personal data require sign-in.
`

/** Selects the skill card whose name starts with `title` once the list has loaded. */
function SelectSkill({ title, children }: { title: string; children: ReactNode }): JSX.Element {
  useEffect(() => {
    const id = window.setTimeout(() => {
      const cards = [...document.querySelectorAll<HTMLButtonElement>('.skl-card-main')]
      cards.find((card) => card.textContent?.startsWith(title))?.click()
    }, 500)
    return () => window.clearTimeout(id)
  }, [title])
  return <>{children}</>
}

/** The sample app's function secrets (names and dates only: values are never shown). */
const secrets: SecretsState = {
  status: 'ready',
  functionsEnabled: true,
  rayfinVersion: '1.36.2',
  secrets: [
    {
      name: 'OPENAI_API_KEY',
      description: 'Summarizes expense notes',
      declared: true,
      stored: true,
      createdAt: new Date(Date.now() - 9 * 86_400_000).toISOString(),
      updatedAt: new Date(Date.now() - 2 * 86_400_000).toISOString()
    },
    {
      name: 'SLACK_WEBHOOK_URL',
      description: 'Posts approved expenses to #finance',
      declared: true,
      stored: false
    },
    {
      name: 'STRIPE_SECRET_KEY',
      description: 'Reimburses approved expenses',
      declared: true,
      stored: true,
      createdAt: new Date(Date.now() - 30 * 86_400_000).toISOString(),
      updatedAt: new Date(Date.now() - 30 * 86_400_000).toISOString()
    }
  ]
}

/** Selects the secret row named `name` once the list has loaded. */
function SelectSecret({ name, children }: { name: string; children: ReactNode }): JSX.Element {
  useEffect(() => {
    const id = window.setTimeout(() => {
      const rows = [...document.querySelectorAll<HTMLButtonElement>('.sec-row')]
      rows.find((row) => row.textContent?.startsWith(name))?.click()
    }, 500)
    return () => window.clearTimeout(id)
  }, [name])
  return <>{children}</>
}

/*
 * Local development: the sample app running on this computer on the bundled local backend
 * (rayfin-local), for the local preview, Blueprint's Data view, Preview as and the Secrets
 * view's local values. Every person here is made up.
 */

const LOCAL_APP_URL = 'http://localhost:5173/'
const LOCAL_API_URL = 'http://localhost:7171'
const LOCAL_PROJECT_DIR = 'C:\\Users\\avery\\RayfinProjects\\contoso-expenses'
const minutesAgo = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString()
const daysAgo = (days: number): string => new Date(Date.now() - days * 86_400_000).toISOString()

const LOCAL_ENTITIES = ['Expense', 'Report', 'Receipt', 'Category']
const LOCAL_FUNCTIONS = ['summarizeReport', 'syncBudgets', 'archiveReceipts', 'readReceipt']

/** The sample app's local backend, running for a while with the developer signed in. */
function localStatus(projectId: string): LocalStatus {
  const started = minutesAgo(42)
  return {
    projectId,
    state: 'running',
    revision: 7,
    phase: null,
    pid: 18244,
    version: '0.2.0',
    projectRoot: LOCAL_PROJECT_DIR,
    signInAs: 'developer',
    ready: {
      appUrl: LOCAL_APP_URL,
      apiUrl: LOCAL_API_URL,
      embedUrl: `${LOCAL_API_URL}/.rayfin-local/portal/embed`,
      portalUrl: `${LOCAL_API_URL}/.rayfin-local/portal`,
      dataDir: `${LOCAL_PROJECT_DIR}\\.rayfin-local`,
      signInAs: { kind: 'developer' },
      sdk: { version: '1.36.2', supported: true },
      features: {
        data: { enabled: true, entities: LOCAL_ENTITIES },
        functions: { enabled: true, names: LOCAL_FUNCTIONS },
        storage: { enabled: true, folders: ['receipts'] },
        auth: { enabled: true, fabric: true, password: false },
        connectors: [
          { name: 'finance-warehouse', type: 'fabric-warehouse', supported: true },
          { name: 'spend-model', type: 'fabric-semanticmodel', supported: true }
        ]
      },
      time: started
    },
    analysis: {
      ok: true,
      sdk: { version: '1.36.2', supported: true },
      entities: LOCAL_ENTITIES,
      storageFolders: ['receipts'],
      message: null,
      time: started
    },
    schema: { result: 'unchanged', changes: [], losses: [], message: null, live: false, time: started },
    functions: {
      state: 'ready',
      names: LOCAL_FUNCTIONS,
      errors: [],
      message: null,
      typesError: null,
      time: started
    },
    vite: { state: 'ready', url: LOCAL_APP_URL, version: '7.1.3', message: null, time: started },
    config: null,
    warnings: [],
    newerSdk: false,
    error: null,
    stopped: null,
    crashes: 0,
    startedAt: started,
    updatedAt: minutesAgo(3)
  }
}

/** Its recent output, as the supervisor records it. */
const LOCAL_OUTPUT: Array<[minutes: number, source: string, line: string]> = [
  [42, 'rayfin-local', 'rayfin-local 0.2.0 is starting Contoso Expenses.'],
  [42, 'rayfin-local', 'Analyzed the app (Rayfin 1.36.2): 4 entities.'],
  [42, 'rayfin-local', 'The database is up to date.'],
  [42, 'rayfin-local', 'Building the functions…'],
  [41, 'rayfin-local', `Functions ready: ${LOCAL_FUNCTIONS.join(', ')}.`],
  [41, 'vite', '  VITE v7.1.3  ready in 612 ms'],
  [41, 'vite', `  ➜  Local:   ${LOCAL_APP_URL}`],
  [41, 'rayfin-local', `Vite is serving ${LOCAL_APP_URL}.`],
  [41, 'rayfin-local', `Ready: the app at ${LOCAL_APP_URL}, the backend at ${LOCAL_API_URL}.`],
  [26, 'functions', 'summarizeReport: completed in 840 ms'],
  [12, 'vite', '[vite] hmr update /src/pages/Expenses.tsx, /src/index.css'],
  [3, 'vite', '[vite] hmr update /src/components/ExpenseTable.tsx']
]

function localLogs(projectId: string): LocalLogEvent[] {
  return LOCAL_OUTPUT.map(([minutes, source, line], i) => ({
    projectId,
    seq: i + 1,
    source,
    level: 'info',
    line,
    time: minutesAgo(minutes)
  }))
}

/** The developer (the sample user's own account) and two local test users. */
const localUsers: LocalUser[] = [
  {
    id: 'f2c4a7e1-5b3d-4c8e-9a61-7d2e8b4f0c13',
    username: 'avery.chen@contoso.com',
    email: 'avery.chen@contoso.com',
    createdAt: daysAgo(6),
    signIn: ['entra'],
    developer: true
  },
  {
    id: '8d1e6b2a-3f4c-4a9d-b7e5-0c6a2f9d1e48',
    username: 'jordan.lee@example.com',
    email: 'jordan.lee@example.com',
    createdAt: daysAgo(2),
    signIn: [],
    developer: false
  },
  {
    id: '4b7f0e93-2c1a-4d6b-8e5f-9a3c7d1b2e60',
    username: 'sam.rivera@example.com',
    email: 'sam.rivera@example.com',
    createdAt: daysAgo(1),
    signIn: ['password'],
    developer: false
  }
]

const localIdentity: LocalIdentity = { kind: 'developer', user: localUsers[0] }

const AVERY = localUsers[0].id
const JORDAN = localUsers[1].id
const CATEGORY_IDS = ['3a9c1f42-7e2b-4d8a-9c5e-1b6f0d4a8e21', '9e4b2c71-0a5d-4f3e-8b6c-2d7a1e9f5c34', 'c7d1e8a3-4b9f-4e2c-a6d5-8f3b0e1c9a47', '5f2a9d6e-8c1b-4a7e-9d3f-6e0b4c2a1d58']
const REPORT_IDS = ['2b8e5c1d-9f4a-4c3e-b7d2-0a6e1f8c5b39', 'e6a3f9c2-1d7b-4e8a-9c4f-3b5d0e2a7f16', '7c0d4b8e-2a5f-4d1c-8e9b-6f3a1c7d0e82']

/** Sample rows per entity: the columns rayfin-local reports, and the rows it formats. */
const localTables: Record<string, { columns: LocalColumn[]; rows: Record<string, unknown>[] }> = {
  Category: {
    columns: [
      { name: 'id', type: 'uuid', key: true },
      { name: 'name', type: 'text', key: false }
    ],
    rows: ['Travel', 'Meals', 'Software', 'Office'].map((name, i) => ({ id: CATEGORY_IDS[i], name }))
  },
  Report: {
    columns: [
      { name: 'id', type: 'uuid', key: true },
      { name: 'title', type: 'text', key: false }
    ],
    rows: ['October travel', 'Team offsite', 'Q4 software'].map((title, i) => ({ id: REPORT_IDS[i], title }))
  },
  Expense: {
    columns: [
      { name: 'id', type: 'uuid', key: true },
      { name: 'owner_id', type: 'text', key: false },
      { name: 'amount', type: 'decimal', key: false },
      { name: 'spentAt', type: 'date', key: false },
      { name: 'category_id', type: 'uuid', key: false },
      { name: 'report_id', type: 'uuid', key: false }
    ],
    rows: [
      [412.6, '2026-10-02', 0, 0],
      [38.4, '2026-10-02', 1, 0],
      [129.99, '2026-10-05', 2, 2],
      [64.2, '2026-10-07', 1, 1],
      [18.75, '2026-10-09', 3, 1],
      [256.0, '2026-10-12', 0, 0],
      [42.5, '2026-10-14', 1, 1],
      [19.0, '2026-10-16', 2, 2],
      [88.3, '2026-10-19', 3, null],
      [23.1, '2026-10-21', 1, null],
      [540.0, '2026-10-24', 0, 0],
      [12.4, '2026-10-27', 3, null]
    ].map(([amount, spentAt, category, report], i) => ({
      id: `a${i.toString(16)}5e1c9d-4b2f-4c8a-9e7d-${(0x3f1b2c4d5e60 + i * 0x1111).toString(16)}`,
      owner_id: i % 4 === 3 ? JORDAN : AVERY,
      amount,
      spentAt,
      category_id: CATEGORY_IDS[category as number],
      report_id: report === null ? null : REPORT_IDS[report as number]
    }))
  },
  Receipt: {
    columns: [
      { name: 'id', type: 'uuid', key: true },
      { name: 'owner_id', type: 'text', key: false },
      { name: 'fileName', type: 'text', key: false },
      { name: 'expense_id', type: 'uuid', key: false }
    ],
    rows: ['hotel-folio.pdf', 'team-lunch.jpg', 'design-tool-invoice.pdf', 'taxi-airport.jpg', 'monitor-stand.jpg'].map(
      (fileName, i) => ({
        id: `b${i}7d2e4a-8c1f-4b6e-9a3d-${(0x5c2e7a9b1d40 + i * 0x2222).toString(16)}`,
        owner_id: AVERY,
        fileName,
        expense_id: null
      })
    )
  }
}

const localEntities: LocalEntity[] = LOCAL_ENTITIES.map((name) => ({ name, rows: localTables[name].rows.length }))

/** The sample app's storage folder of receipt files. */
const localFolders: LocalStorageFolder[] = [{ name: 'receipts', displayName: 'Receipts', files: 5, bytes: 1_843_200 }]

/** Which screenshot this page renders. */
const SHOT = new URLSearchParams(location.search).get('shot') ?? ''

/**
 * The seed data the sample app declares in `rayfin/seed`: the same rows and receipt files, the
 * developer's and a test user's. `seed-offer` shows the preview offering it to empty local data.
 */
const localSeed: LocalSeed = {
  exists: true,
  entities: LOCAL_ENTITIES.map((name) => ({
    name,
    file: `rayfin/seed/data/${name}.json`,
    rows: localTables[name].rows.length
  })),
  storage: [{ folder: 'receipts', files: 5, bytes: 1_843_200 }],
  users: ['$developer', '$user:jordan.lee@example.com'],
  problems: []
}
const seedOffer = SHOT === 'seed-offer'

/** A page of an entity's sample rows, sorted the way the Data view asks. */
function localRows(entity: string, offset: number, limit: number, orderBy?: string, desc?: boolean): LocalRows {
  const table = localTables[entity] ?? { columns: [], rows: [] }
  const rows = [...table.rows]
  if (orderBy) {
    const rank = (a: unknown, b: unknown): number =>
      a === b
        ? 0
        : a === null || a === undefined
          ? -1
          : b === null || b === undefined
            ? 1
            : typeof a === 'number' && typeof b === 'number'
              ? a - b
              : String(a).localeCompare(String(b))
    rows.sort((a, b) => (desc ? -1 : 1) * rank(a[orderBy], b[orderBy]))
  }
  return { columns: table.columns, rows: rows.slice(offset, offset + limit), total: rows.length }
}

/** Where each of the Secrets view's sample secrets gets its value on this computer. */
const localSecrets: LocalSecret[] = [
  { name: 'OPENAI_API_KEY', declared: true, description: 'Summarizes expense notes', source: 'local' },
  { name: 'SLACK_WEBHOOK_URL', declared: true, description: 'Posts approved expenses to #finance', source: 'none' },
  { name: 'STRIPE_SECRET_KEY', declared: true, description: 'Reimburses approved expenses', source: 'local' }
]

/* Blueprint: the sample app's files, as Blueprint reads them, and what Fabric says about them. */

const FINANCE_WS = '11111111-1111-4111-8111-111111111111'
const FINANCE_WAREHOUSE = '22222222-2222-4222-8222-222222222222'
const SPEND_MODEL = '33333333-3333-4333-8333-333333333333'
const BUDGETS_MODEL = '44444444-4444-4444-8444-444444444444'
const APPS_WS = '55555555-5555-4555-8555-555555555555'
const EXPENSES_ITEM = '66666666-6666-4666-8666-666666666666'
const EXPENSES_URL = 'https://contoso-expenses-1a2b3c4d5e-westus.webapp.fabricapps.net'

/**
 * Contoso Expenses: a website with sign-in, four tables, file storage, two connectors to
 * Finance analytics, two semantic models in fabric.yaml, and four functions that reach
 * Fabric, Azure and a receipt-reading web API. Its pages use all of the app but Budgets.
 */
const expensesFiles: Record<string, string> = {
  'src/App.tsx': `const expenses = await client.data.Expense.select(['id', 'amount']).execute()
const reports = await client.data.Report.select(['id', 'title']).execute()
await client.storage.Receipts.upload(name, file)
const receipt = await client.functions.readReceipt.invoke({ image })
const spend = useSemanticModelQuery({ connection: 'spend-model', query })
`,
  'rayfin/rayfin.yml': `id: contoso-expenses
name: Contoso Expenses
version: 1.0.0
services:
  auth:
    enabled: true
    fabric:
      enabled: true
    allowedRedirectUris:
      - http://localhost:5173
      - ${EXPENSES_URL}
  data:
    enabled: true
    dialect: mssql
  staticHosting:
    enabled: true
    folder: dist
    assetAccess: protected
  functions:
    enabled: true
    auth:
      type: application
  storage:
    enabled: true
connectors:
  - name: finance-warehouse
    type: fabric-warehouse
    config:
      workspaceId: ${FINANCE_WS}
      itemId: ${FINANCE_WAREHOUSE}
    auth:
      type: application
    operations:
      - name: read
  - name: spend-model
    type: fabric-semanticmodel
    version: '1'
    config:
      workspaceId: ${FINANCE_WS}
      itemId: ${SPEND_MODEL}
    auth:
      type: delegated
secrets:
  - name: RECEIPT_OCR_KEY
    description: Key for the receipt reader
`,
  'fabric.yaml': `activeProfile: default
profiles:
  default:
    semanticModels:
      spend:
        workspaceId: ${FINANCE_WS}
        itemId: ${SPEND_MODEL}
      budgets:
        workspaceId: ${FINANCE_WS}
        itemId: ${BUDGETS_MODEL}
`,
  'rayfin/data/schema.ts': `import { Category } from './Category.js'
import { Expense } from './Expense.js'
import { Receipt } from './Receipt.js'
import { Report } from './Report.js'
export const schema = [Expense, Report, Receipt, Category]
`,
  'rayfin/data/Expense.ts': `import { entity, authenticated, uuid, text, decimal, date, one } from '@microsoft/rayfin-core'
import { Category } from './Category.js'
import { Report } from './Report.js'
@entity()
@authenticated('*', { policy: (q, claims) => q.where('owner_id', claims.sub) })
export class Expense {
  @uuid() id!: string
  @text() owner_id!: string
  @decimal() amount!: number
  @date() spentAt!: Date
  @one(() => Category) category!: Category
  @one(() => Report) report!: Report
}
`,
  'rayfin/data/Report.ts': `import { entity, anonymous, uuid, text } from '@microsoft/rayfin-core'
@entity()
@anonymous('read')
export class Report {
  @uuid() id!: string
  @text() title!: string
}
`,
  'rayfin/data/Receipt.ts': `import { entity, authenticated, uuid, text, one } from '@microsoft/rayfin-core'
import { Expense } from './Expense.js'
@entity()
@authenticated('*', { policy: (q, claims) => q.where('owner_id', claims.sub) })
export class Receipt {
  @uuid() id!: string
  @text() owner_id!: string
  @text() fileName!: string
  @one(() => Expense) expense!: Expense
}
`,
  'rayfin/data/Category.ts': `import { entity, authenticated, uuid, text } from '@microsoft/rayfin-core'
@entity()
@authenticated('read')
export class Category {
  @uuid() id!: string
  @text() name!: string
}
`,
  'rayfin/functions/src/function_app.ts': `import { AudienceType, UserDataFunctions, type RayfinContext } from '@microsoft/fabric-user-data-functions'
import type { AppSchema } from '../../data/schema.js'

const udf = new UserDataFunctions()

udf.func(
  'summarizeReport',
  async (ctx: RayfinContext<AppSchema, AudienceType.AzureAI>): Promise<string> => ctx.Tokens.AzureAI,
  []
)

udf.func('syncBudgets', async (ctx: RayfinContext<AppSchema, AudienceType.Sql | AudienceType.Fabric>) => 1, [])

udf.func('archiveReceipts', async (ctx: RayfinContext<AppSchema, AudienceType.Storage>) => ctx.Tokens.Storage, [])

udf.func(
  'readReceipt',
  async (ctx: RayfinContext<AppSchema>, image: string) => {
    const res = await fetch('https://api.mindee.net/v1/products/mindee/expense_receipts/v5/predict', {
      method: 'POST',
      headers: { Authorization: 'Token ' + ctx.Secrets.RECEIPT_OCR_KEY },
      body: image
    })
    return res.json()
  },
  []
)
`
}

const OWNER_POLICY = `@role('authenticated', '*', {
  policy: (claims, item) => claims.sub.eq(item.owner_id),
})`

/**
 * Contoso Expenses as a Universal App, with expenses filed in reports and tagged through a
 * join entity: the Data model view's relationship lines. The entities are the ones Learn
 * Rayfin with Ray's lesson 5 shows (scripts/videos/lessons/05-relationships/snippets.ts).
 */
const relationsFiles: Record<string, string> = {
  'rayfin/rayfin.yml': `id: contoso-expenses
name: Contoso Expenses
version: 1.0.0
services:
  auth:
    enabled: true
    fabric:
      enabled: true
  data:
    enabled: true
    dialect: mssql
    path: packages/data
    buildCommand: npm run build
  staticHosting:
    enabled: true
    path: packages/frontend
    folder: dist
    buildCommand: npm run build:fabric
    assetAccess: protected
`,
  'packages/data/src/index.ts': `import { Expense } from './Expense.js';
import { ExpenseTag } from './ExpenseTag.js';
import { Report } from './Report.js';
import { Tag } from './Tag.js';

export { Expense, ExpenseTag, Report, Tag };
export const schema = [Expense, Report, Tag, ExpenseTag];
`,
  'packages/data/src/Expense.ts': `import { date, decimal, entity, one, role, set, text, uuid } from '@microsoft/rayfin-core';
import { Report } from './Report.js';

@entity()
${OWNER_POLICY}
export class Expense {
  @uuid() id!: string;
  @date() spentOn!: Date;
  @decimal({ min: 0 }) amount!: number;
  @set('Travel', 'Meals', 'Software', 'Office')
  category!: 'Travel' | 'Meals' | 'Software' | 'Office';
  @text({ optional: true, max: 500 }) note?: string;
  @date() createdAt!: Date;
  @one(() => Report, { optional: true }) report?: Report;
  @text({ max: 200 }) owner_id!: string;
}
`,
  'packages/data/src/Report.ts': `import { entity, many, role, text, uuid } from '@microsoft/rayfin-core';
import { Expense } from './Expense.js';

@entity()
${OWNER_POLICY}
export class Report {
  @uuid() id!: string;
  @text({ max: 200 }) title!: string;
  @many(() => Expense) expenses?: Expense[];
  @text({ max: 200 }) owner_id!: string;
}
`,
  'packages/data/src/Tag.ts': `import { entity, role, text, uuid } from '@microsoft/rayfin-core';

@entity()
${OWNER_POLICY}
export class Tag {
  @uuid() id!: string;
  @text({ max: 50 }) name!: string;
  @text({ max: 200 }) owner_id!: string;
}
`,
  'packages/data/src/ExpenseTag.ts': `import { entity, one, role, text, uuid } from '@microsoft/rayfin-core';
import { Expense } from './Expense.js';
import { Tag } from './Tag.js';

@entity()
${OWNER_POLICY}
export class ExpenseTag {
  @uuid() id!: string;
  @uuid() expense_id!: string;
  @one(() => Expense) expense!: Expense;
  @uuid() tag_id!: string;
  @one(() => Tag) tag!: Tag;
  @text({ max: 200 }) owner_id!: string;
}
`
}

/**
 * The same app with Report's permission decorator left out: the Data model view's access dots and
 * Harden, as Learn Rayfin with Ray's lesson 6 shows them (`model-access`).
 */
const accessFiles: Record<string, string> = {
  ...relationsFiles,
  'packages/data/src/Report.ts': relationsFiles['packages/data/src/Report.ts']
    .replace(`${OWNER_POLICY}\n`, '')
    .replace('entity, many, role, text', 'entity, many, text')
}

/* Supporting items: semantic models Copilot defined for the sample app, in Contoso Apps. */

const TRENDS_MODEL = 'd1111111-1111-4111-8111-111111111111'
const VENDORS_MODEL = 'd2222222-2222-4222-8222-222222222222'
const TRENDS_KEY = 'd3333333-3333-4333-8333-333333333333'
const VENDORS_KEY = 'd4444444-4444-4444-8444-444444444444'
const FORECAST_KEY = 'd5555555-5555-4555-8555-555555555555'
const EXPENSES_LAKE = 'd6666666-6666-4666-8666-666666666666'
const EXPENSES_LAKE_KEY = 'd7777777-7777-4777-8777-777777777777'
const hoursAgo = (hours: number): string => new Date(Date.now() - hours * 3_600_000).toISOString()
const datasetUrl = (item: string): string =>
  `https://app.powerbi.com/groups/${APPS_WS}/datasets/${item}/details`

/** The sample app's supporting items: a lakehouse its expenses are staged in, a Direct Lake
 *  model over it that the app reads, one with changes not applied yet, and one not created yet. */
const sampleSupporting: SupportingItemsView = {
  available: true,
  on: true,
  workspace: { id: APPS_WS, name: 'Contoso Apps' },
  target: { id: APPS_WS, name: 'Contoso Apps' },
  items: [
    {
      key: FORECAST_KEY,
      folder: 'Budget forecast.SemanticModel',
      name: 'Budget forecast',
      type: 'SemanticModel',
      status: 'notCreated',
      summary: {
        tables: 2,
        columns: 11,
        measures: 4,
        relationships: 1,
        storage: 'import',
        sources: [
          {
            kind: 'SQL Server',
            function: 'Sql.Database',
            args: ['sql.contoso.com', 'Budgets'],
            local: false
          }
        ]
      }
    },
    {
      key: EXPENSES_LAKE_KEY,
      folder: 'Expenses.Lakehouse',
      name: 'Expenses',
      type: 'Lakehouse',
      status: 'applied',
      itemId: EXPENSES_LAKE,
      appliedAt: hoursAgo(4),
      summary: { tables: 2, columns: 0, measures: 0, relationships: 0, sources: [] },
      tables: [
        {
          name: 'categories',
          source: 'supporting-items/Expenses.Lakehouse/data/categories.csv',
          bytes: 3_400,
          rows: 42,
          loadedAt: hoursAgo(4),
          changed: false
        },
        {
          name: 'expenses',
          source: 'supporting-items/Expenses.Lakehouse/data/expenses.csv',
          bytes: 1_860_000,
          rows: 24_318,
          loadedAt: hoursAgo(4),
          changed: false
        }
      ],
      url: `https://app.fabric.microsoft.com/groups/${APPS_WS}/lakehouses/${EXPENSES_LAKE}`
    },
    {
      key: TRENDS_KEY,
      folder: 'Expense trends.SemanticModel',
      name: 'Expense trends',
      type: 'SemanticModel',
      status: 'applied',
      itemId: TRENDS_MODEL,
      appliedAt: hoursAgo(3),
      summary: {
        tables: 2,
        columns: 14,
        measures: 9,
        relationships: 1,
        storage: 'directLake',
        sources: [
          {
            kind: 'Fabric Lakehouse',
            function: 'AzureStorage.DataLake',
            args: [`https://onelake.dfs.fabric.microsoft.com/${APPS_WS}/${EXPENSES_LAKE}`],
            local: false,
            item: 'Expenses'
          }
        ]
      },
      url: datasetUrl(TRENDS_MODEL)
    },
    {
      key: VENDORS_KEY,
      folder: 'Vendor spend.SemanticModel',
      name: 'Vendor spend',
      type: 'SemanticModel',
      status: 'changed',
      itemId: VENDORS_MODEL,
      appliedAt: hoursAgo(50),
      summary: {
        tables: 3,
        columns: 17,
        measures: 5,
        relationships: 2,
        storage: 'import',
        sources: [
          {
            kind: 'SQL Server',
            function: 'Sql.Database',
            args: ['sql.contoso.com', 'Purchasing'],
            local: false
          }
        ]
      },
      url: datasetUrl(VENDORS_MODEL)
    }
  ]
}

/** What Fabric says about the three the app created: all there, the models refreshed. */
const sampleSupportingFabric: SupportingFabricState[] = [
  {
    key: EXPENSES_LAKE_KEY,
    exists: true,
    tables: ['categories', 'expenses'],
    needsSignIn: false
  },
  {
    key: TRENDS_KEY,
    exists: true,
    drift: false,
    refresh: 'succeeded',
    refreshedAt: hoursAgo(2),
    needsSignIn: false
  },
  {
    key: VENDORS_KEY,
    exists: true,
    drift: false,
    refresh: 'succeeded',
    refreshedAt: hoursAgo(49),
    needsSignIn: false
  }
]

/** The card Fabricator shows before it creates the semantic model the docs' prompt asks for. */
const sampleSupportingReview: SupportingReview = {
  id: 'r1',
  kind: 'apply',
  state: 'pending',
  reason: 'the monthly revenue dashboard',
  workspace: { id: APPS_WS, name: 'Contoso Apps' },
  account: 'avery.chen@contoso.com',
  items: [
    {
      key: 'f1111111-1111-4111-8111-111111111111',
      name: 'Sales',
      type: 'SemanticModel',
      folder: 'supporting-items/Sales.SemanticModel',
      change: 'create',
      summary: {
        tables: 3,
        columns: 21,
        measures: 3,
        relationships: 2,
        storage: 'import',
        sources: [
          {
            kind: 'Snowflake',
            function: 'Snowflake.Databases',
            args: ['contoso.snowflakecomputing.com', 'COMPUTE_WH'],
            local: false
          }
        ]
      },
      checks: [
        {
          code: 'one-side-key',
          table: 'Customers',
          column: 'CustomerKey',
          detail: 'Orders[CustomerKey]'
        },
        {
          code: 'one-side-key',
          table: 'Products',
          column: 'ProductKey',
          detail: 'Orders[ProductKey]'
        }
      ],
      state: 'pending'
    }
  ]
}

/** The sample app with Expense trends, its supporting model, connected in fabric.yaml. */
const supportingFiles: Record<string, string> = {
  ...expensesFiles,
  'fabric.yaml': `${expensesFiles['fabric.yaml']}      expenseTrends:
        workspaceId: ${APPS_WS}
        itemId: ${TRENDS_MODEL}
`
}

const LOAD_KEY = 'd8888888-8888-4888-8888-888888888888'

/** The sample app before it had functions, on Expense trends: a small app with a pipeline behind it. */
const pipelineFiles: Record<string, string> = {
  ...expensesFiles,
  'rayfin/rayfin.yml': `id: contoso-expenses
name: Contoso Expenses
version: 1.0.0
services:
  auth:
    enabled: true
    fabric:
      enabled: true
  data:
    enabled: true
  staticHosting:
    enabled: true
    folder: dist
    assetAccess: protected
connectors:
  - name: expense-trends
    type: fabric-semanticmodel
    config:
      workspaceId: ${APPS_WS}
      itemId: ${TRENDS_MODEL}
    auth:
      type: delegated
`,
  'fabric.yaml': 'activeProfile: default\nprofiles: {}\n',
  'src/App.tsx': `const expenses = await client.data.Expense.select(['id', 'amount']).execute()
const trends = useSemanticModelQuery({ connection: 'expense-trends', query })
`,
  'rayfin/functions/src/function_app.ts': ''
}

/** Its supporting items: a notebook fills the Expenses lakehouse, which Expense trends reads. */
const samplePipeline: SupportingItemsView = {
  ...sampleSupporting,
  items: [
    {
      key: LOAD_KEY,
      folder: 'Load expenses.Notebook',
      name: 'Load expenses',
      type: 'Notebook',
      status: 'applied',
      itemId: 'd9999999-9999-4999-8999-999999999999',
      appliedAt: hoursAgo(28),
      notebook: {
        lakehouse: 'Expenses',
        cells: 4,
        sqlCells: 1,
        parameters: ['start_date'],
        writes: ['expenses', 'monthly_totals'],
        sources: [
          { kind: 'database', detail: 'sql.contoso.com (sqlserver)' },
          { kind: 'secret', detail: 'sql-password (kv-expenses)' }
        ]
      },
      url: `https://app.fabric.microsoft.com/groups/${APPS_WS}/synapsenotebooks/${LOAD_KEY}`
    },
    ...sampleSupporting.items
      .filter((item) => item.key === EXPENSES_LAKE_KEY || item.key === TRENDS_KEY)
      .map((item) =>
        item.key === EXPENSES_LAKE_KEY
          ? {
              ...item,
              tables: item.tables!.filter((table) => table.name === 'categories'),
              written: ['expenses', 'monthly_totals'].map((name) => ({
                name,
                notebook: 'Load expenses',
                writtenAt: hoursAgo(2)
              }))
            }
          : item
      )
  ]
}

const samplePipelineFabric: SupportingFabricState[] = [
  ...sampleSupportingFabric,
  { key: LOAD_KEY, exists: true, run: 'succeeded', ranAt: hoursAgo(2), needsSignIn: false }
]

/** The supporting items a shot has, and what Fabric says about them; none in the others. */
const SHOT_SUPPORTING: Record<string, [SupportingItemsView, SupportingFabricState[]]> = {
  'supporting-items': [sampleSupporting, sampleSupportingFabric],
  'blueprint-pipeline': [samplePipeline, samplePipelineFabric]
}

/** The sample app's files a shot reads: the Universal App with related entities for the Data model shots. */
const SHOT_FILES: Record<string, Record<string, string>> = {
  'model-relations': relationsFiles,
  'model-access': accessFiles,
  'supporting-items': supportingFiles,
  'blueprint-pipeline': pipelineFiles
}
const projectFiles: Record<string, string> =
  SHOT_FILES[new URLSearchParams(location.search).get('shot') ?? ''] ?? expensesFiles

/** The project's file tree holding `paths`, as `projects.files.tree` returns it. */
function fileTree(paths: string[]): FileNode[] {
  const root: FileNode[] = []
  for (const path of paths) {
    let level = root
    const parts = path.split('/')
    parts.forEach((name, i) => {
      const at = parts.slice(0, i + 1).join('/')
      const leaf = i === parts.length - 1
      let node = level.find((n) => n.path === at)
      if (!node) {
        node = leaf ? { name, path: at, type: 'file' } : { name, path: at, type: 'dir', children: [] }
        level.push(node)
      }
      level = node.children ?? []
    })
  }
  return root
}

/** The workspaces the sample app (Contoso Apps) and its data (Finance analytics) live in. */
const expensesWorkspaces: FabricWorkspace[] = [
  { id: APPS_WS, displayName: 'Contoso Apps', type: 'Workspace', sku: 'F8', region: 'West US', capacityKind: 'fabric', eligible: true },
  { id: FINANCE_WS, displayName: 'Finance analytics', type: 'Workspace', sku: 'F64', region: 'West US 2', capacityKind: 'fabric', eligible: true }
]

/** Semantic models by workspace id. */
const workspaceModels: Record<string, WorkspaceModel[]> = {
  [FINANCE_WS]: [
    { id: SPEND_MODEL, name: 'Spend analysis' },
    { id: BUDGETS_MODEL, name: 'Budgets 2026' }
  ]
}

/** What Add data and AI finds in each workspace, by id (the Finance warehouse and Spend
 *  analysis are already connected to the sample app). */
const workspaceData: Record<string, WorkspaceDataItem[]> = {
  [FINANCE_WS]: [
    { id: FINANCE_WAREHOUSE, name: 'Finance warehouse', type: 'Warehouse' },
    { id: 'a1111111-1111-4111-8111-111111111111', name: 'Ledger', type: 'SQLDatabase' },
    { id: 'a2222222-2222-4222-8222-222222222222', name: 'Raw transactions', type: 'Lakehouse' },
    { id: SPEND_MODEL, name: 'Spend analysis', type: 'SemanticModel' },
    {
      id: 'a5555555-5555-4555-8555-555555555555',
      name: 'Travel spend',
      type: 'SemanticModel',
      description: 'Trips and travel costs by team'
    },
    {
      id: 'a6666666-6666-4666-8666-666666666666',
      name: 'Ask Finance',
      type: 'DataAgent',
      description: 'Answers questions about spend and budgets'
    }
  ],
  [APPS_WS]: [{ id: 'a4444444-4444-4444-8444-444444444444', name: 'Contoso Expenses', type: 'SQLDatabase' }]
}

/** Every workspace the sample user can open, for Add Fabric data. */
const dataWorkspaces: FabricWorkspace[] = [
  ...expensesWorkspaces,
  { id: 'b1111111-1111-4111-8111-111111111111', displayName: 'Marketing', type: 'Workspace', sku: 'F8', region: 'West US', capacityKind: 'fabric', eligible: true },
  { id: 'b2222222-2222-4222-8222-222222222222', displayName: 'Operations', type: 'Workspace', sku: 'F16', region: 'West US', capacityKind: 'fabric', eligible: true },
  { id: 'b3333333-3333-4333-8333-333333333333', displayName: 'Sales insights', type: 'Workspace', sku: 'F64', region: 'West US 2', capacityKind: 'fabric', eligible: true }
]

/** What the data-chips shot waits to send: data from the connect-data shot, and two AI models. */
const financeItem = (name: string): WorkspaceDataItem =>
  workspaceData[FINANCE_WS].find((item) => item.name === name) as WorkspaceDataItem
const pickedData: DataSource[] = [
  {
    workspaceId: FINANCE_WS,
    workspaceName: 'Finance analytics',
    item: financeItem('Travel spend'),
    uses: ['dax', 'questions']
  },
  {
    workspaceId: FINANCE_WS,
    workspaceName: 'Finance analytics',
    item: financeItem('Raw transactions')
  }
]

/* AI models: the sample user's Microsoft Foundry resources, found with their Azure CLI sign-in. */

const FOUNDRY_SUB = 'e1111111-1111-4111-8111-111111111111'
const foundryResource = (
  name: string,
  kind: string,
  location: string,
  yours: boolean,
  keysAllowed: boolean
): FoundryResource => ({
  id: `/subscriptions/${FOUNDRY_SUB}/resourceGroups/contoso-ai/providers/Microsoft.CognitiveServices/accounts/${name}`,
  name,
  kind,
  location,
  subscriptionId: FOUNDRY_SUB,
  resourceGroup: 'contoso-ai',
  endpoint: `https://${name}.openai.azure.com/`,
  keysAllowed,
  yours
})
const foundryResources: FoundryResource[] = [
  foundryResource('contoso-ai', 'AIServices', 'eastus2', true, false),
  foundryResource('contoso-openai', 'OpenAI', 'swedencentral', true, true),
  foundryResource('fabrikam-research', 'AIServices', 'westus3', false, false)
]
const foundryDeployment = (
  name: string,
  format: string,
  capabilities: string[],
  tokensPerMinute: number,
  version: string,
  model = name
): FoundryDeployment => ({
  name,
  model,
  version,
  format,
  sku: 'GlobalStandard',
  tokensPerMinute,
  capabilities,
  state: 'Succeeded'
})
const foundryDeployments: Record<string, FoundryDeployment[]> = {
  [foundryResources[0].id]: [
    foundryDeployment(
      'gpt-5.4-mini',
      'OpenAI',
      ['chatCompletion', 'responses'],
      1_000_000,
      '2026-03-17'
    ),
    foundryDeployment('gpt-5.4', 'OpenAI', ['chatCompletion', 'responses'], 500_000, '2026-03-05'),
    foundryDeployment(
      'Llama-4-Maverick',
      'Meta',
      ['chatCompletion'],
      150_000,
      '1',
      'Llama-4-Maverick-17B-128E-Instruct-FP8'
    ),
    foundryDeployment('text-embedding-3-small', 'OpenAI', ['embeddings'], 350_000, '1')
  ],
  [foundryResources[1].id]: [
    foundryDeployment(
      'gpt-4.1-mini',
      'OpenAI',
      ['chatCompletion', 'responses'],
      250_000,
      '2025-04-14'
    ),
    foundryDeployment('whisper', 'OpenAI', ['audio'], 3_000, '001')
  ],
  [foundryResources[2].id]: [
    foundryDeployment(
      'gpt-6-luna',
      'OpenAI',
      ['chatCompletion', 'responses'],
      250_000,
      '2026-09-22'
    )
  ]
}
/** The sample user can call contoso-ai's models; contoso-openai needs a role they can give themselves, or its key. */
const foundryAccess = (id: string): FoundryAccess =>
  id === foundryResources[0].id
    ? {
        ok: true,
        needsLogin: false,
        canCall: true,
        canGrant: true,
        canUseKey: false,
        role: 'Foundry User'
      }
    : id === foundryResources[1].id
      ? {
          ok: true,
          needsLogin: false,
          canCall: false,
          canGrant: true,
          canUseKey: true,
          role: 'Cognitive Services OpenAI User'
        }
      : {
          ok: true,
          needsLogin: false,
          canCall: false,
          canGrant: false,
          canUseKey: false,
          role: 'Foundry User'
        }

/** What the data-chips shot's models are: one called with Microsoft Entra ID, one with its resource's key. */
const pickedModels: ModelSource[] = [
  {
    resource: foundryResources[0],
    deployment: foundryDeployments[foundryResources[0].id][0],
    auth: 'entra'
  },
  {
    resource: foundryResources[1],
    deployment: foundryDeployments[foundryResources[1].id][0],
    auth: 'key'
  }
]

/* App gallery: every Rayfin app the sample user can open in Fabric, most of them not on this computer. */

const SALES_WS = 'c1111111-1111-4111-8111-111111111111'
const MARKETING_WS = 'b1111111-1111-4111-8111-111111111111'
const OPERATIONS_WS = 'b2222222-2222-4222-8222-222222222222'
const TRIPS_WS = 'e1111111-1111-4111-8111-111111111111'

const galleryApp = (
  n: number,
  name: string,
  workspaceId: string,
  workspaceName: string,
  over: Partial<GalleryApp> = {}
): GalleryApp => {
  const id = over.id ?? `f${n}f${n}f${n}f${n}-${n}${n}${n}${n}-4${n}${n}${n}-8${n}${n}${n}-${String(n).repeat(12)}`
  return {
    id,
    name,
    workspaceId,
    workspaceName,
    portalUrl: `https://app.fabric.microsoft.com/groups/${workspaceId}/appbackends/${id}`,
    ...over
  }
}

const galleryApps: GalleryApp[] = [
  galleryApp(0, 'contoso-expenses', APPS_WS, 'Contoso Apps', {
    id: EXPENSES_ITEM,
    description: 'Submit expenses, attach receipts, and approve your team’s reports.',
    local: { projectId: 'p2', projectName: 'Contoso Expenses' },
    hostingUrl: EXPENSES_URL
  }),
  galleryApp(1, 'budget-planner', FINANCE_WS, 'Finance analytics', {
    description: 'Plan next year’s budget by department, with this year’s spend beside it.'
  }),
  galleryApp(2, 'vendor-portal', FINANCE_WS, 'Finance analytics', {
    description: 'Vendors upload invoices and follow their payments.'
  }),
  galleryApp(3, 'campaign-tracker', MARKETING_WS, 'Marketing', {
    description: 'Campaigns, budgets and results in one place.',
    local: { projectId: 'p3', projectName: 'Campaign tracker' }
  }),
  galleryApp(4, 'event-check-in', MARKETING_WS, 'Marketing'),
  galleryApp(5, 'field-inspections', OPERATIONS_WS, 'Operations', {
    description: 'Inspectors record site visits, photos and follow-ups from the field.'
  }),
  galleryApp(6, 'inventory-counts', OPERATIONS_WS, 'Operations'),
  galleryApp(7, 'trip-logger', TRIPS_WS, 'Trips', {
    description: 'Log business trips and mileage.',
    team: { workspaceId: sampleWorkspace.id, name: sampleWorkspace.name, preview: false },
    local: { projectId: 'p1', projectName: 'Trip Logger' }
  }),
  galleryApp(8, 'sales-dashboard', SALES_WS, 'Sales analytics', { description: 'Daily sales by region and store.' }),
  galleryApp(9, 'store-scorecards', SALES_WS, 'Sales analytics'),
  galleryApp(1, 'onboarding-checklist', 'c0000000-0000-4000-8000-000000000000', 'My workspace', {
    id: 'f1a2b3c4-1111-4aaa-8bbb-0c1d2e3f4a5b',
    description: 'Tasks for a new hire’s first two weeks.'
  })
]

/** What each app's deploy status says: its address and when it last published. */
const galleryStatuses: Record<string, GalleryStatus> = Object.fromEntries(
  galleryApps.map((app, i) => [
    app.id,
    {
      id: app.id,
      hostingUrl: app.hostingUrl ?? `https://${app.name}-${(i + 3).toString(16).repeat(10)}-westus.webapp.fabricapps.net`,
      publishedAt: [minutesAgo(120), daysAgo(1), daysAgo(9), daysAgo(3), daysAgo(40), minutesAgo(25), daysAgo(16), daysAgo(2), daysAgo(5), daysAgo(70), daysAgo(12)][i]
    }
  ])
)

/** Creating a team workspace: one GitHub account with every permission it needs, and Azure signed in. */
const teamEnv: TeamEnvStatus = {
  enabled: true,
  ghInstalled: true,
  ghSignedIn: true,
  ghUser: 'averychen',
  ghMissingScopes: [],
  ghCanDeleteRepos: false,
  ghAccounts: [
    { login: 'averychen', active: true, signedIn: true, missingScopes: [], canDeleteRepos: false }
  ],
  azSignedIn: true,
  azUser: 'avery.chen@contoso.com'
}

/** Where averychen can create the team's repository. */
const teamOwners: TeamOwnersResult = {
  ok: true,
  owners: [
    { login: 'averychen', isOrg: false },
    { login: 'contoso', isOrg: true, canCreate: true }
  ]
}

/** Repositories offered for an existing-repository setup. */
const teamRepos: TeamReposResult = {
  ok: true,
  repos: [{ fullName: 'contoso/finance-apps', description: 'Apps for the finance team' }]
}

/** The Fabric capacities averychen can create the team's workspaces on. */
const teamCapacities: FabricCapacitiesResult = {
  ok: true,
  capacities: [
    {
      id: '77777777-7777-4777-8777-777777777777',
      displayName: 'contoso-f2',
      sku: 'F2',
      region: 'West US',
      kind: 'fabric',
      eligible: true
    },
    {
      id: '88888888-8888-4888-8888-888888888888',
      displayName: 'contoso-f64',
      sku: 'F64',
      region: 'West US 2',
      kind: 'fabric',
      eligible: true
    }
  ]
}

/** `window.api` with sample responses; anything not listed resolves to undefined. */
const pipelineApps = ['Pilot', 'North America', 'Europe'].map((name, i) => ({
  workspaceId: `5555555${i}-5555-4555-8555-555555555555`,
  itemId: `6666666${i}-6666-4666-8666-666666666666`,
  workspace: `Contoso ${name}`,
  name,
  active: i === 0,
  changes: 3
}))
const pipelineTargets = pipelineApps.map(({ workspaceId, itemId }) => ({ workspaceId, itemId }))

/** The sample app's staged rollout: a check, the pilot, a look at it, then everyone else. */
const pilotFirst: PublishPipeline = {
  id: 'pilot-first',
  name: 'Pilot first',
  steps: [
    { kind: 'script', name: 'Check the app', script: 'check' },
    { kind: 'publish', name: 'Publish to the pilot', targets: pipelineTargets.slice(0, 1), finishStep: false },
    { kind: 'pause', name: 'Try the new version', message: 'Open the pilot app and log an expense.' },
    { kind: 'publish', name: 'Publish to everyone else', targets: pipelineTargets.slice(1), finishStep: true }
  ]
}

/** What the sample run did: `[status, minutes since it started, seconds it took]` per action. */
const pilotRun = ((): PipelineRun => {
  const started = Date.now() - 4.4 * 60_000
  const at = (minutes: number): string => new Date(started + minutes * 60_000).toISOString()
  const task = (step: number, status: PipelineTask['status'], from?: number, to?: number, target?: number): PipelineTask => ({
    step,
    target,
    status,
    attempts: from === undefined ? 0 : 1,
    startedAt: from === undefined ? undefined : at(from),
    finishedAt: to === undefined ? undefined : at(to)
  })
  return {
    id: 'sample-run',
    plan: pilotFirst,
    source: { revision: '4f0c2a91d7e3', digest: '', branch: 'main', folder: '', dirty: false },
    account: 'avery.chen@contoso.com · Contoso',
    destinations: pipelineApps.map((app) => ({ ...app, operation: 'update' as const })),
    startedAt: at(0),
    updatedAt: at(3.1),
    status: 'paused',
    tasks: [
      task(0, 'succeeded', 0, 0.9),
      { ...task(1, 'succeeded', 0.9, 3.1, 0), url: EXPENSES_URL },
      task(2, 'paused', 3.1),
      task(3, 'queued', undefined, undefined, 0),
      task(3, 'queued', undefined, undefined, 1)
    ]
  }
})()

const samplePipelines: PipelineIndex = {
  revision: 'sample',
  saved: [{ scope: 'shared', plan: pilotFirst }],
  selectedId: pilotFirst.id,
  runs: SHOT === 'pipeline-run' ? [pilotRun] : [],
  providers: false
}

const samplePipelineCatalog: PipelineCatalog = {
  targets: pipelineApps,
  scripts: ['check', 'test', 'build'],
  workflows: [],
  parameters: [],
  connectors: [],
  branch: 'main',
  providers: false
}

function installApi(): void {
  const api = {
    openExternal: ok(undefined),
    // The model pickers' lists: Copilot's models, then the ones on your own API keys.
    chat: {
      // The training data shot's student, Gemma 4, runs in Ollama.
      listModels: ok(SHOT === 'training-data' ? [...sampleModels, ollamaGemma] : sampleModels),
      // Auto's "Optimized for" choices come from Copilot, per account; the sample has none.
      autoTiers: ok(null)
    },
    byok: {
      status: ok(sampleByok)
    },
    mcp: {
      list: ok(SHOT === 'mcp-servers' ? [imageMaker, ...sampleMcpServers] : sampleMcpServers),
      check: (id: string) => Promise.resolve(sampleMcpChecks[id] ?? { status: 'failed', error: 'Unknown server.' })
    },
    // Accounts: the sample user's one account in each service. New project's GitHub
    // repository shots add their account on the company's GitHub Enterprise host.
    github: SHOT.startsWith('new-project-github')
      ? sampleEnterpriseGithub
      : {
          accounts: ok({
            ghInstalled: true,
            accounts: [
              {
                id: 'averychen',
                login: 'averychen',
                host: 'github.com',
                active: true,
                signedIn: true
              }
            ]
          })
        },
    accounts: {
      fabric: ok({
        accounts: [{ id: 'a1', user: 'avery.chen@contoso.com', tenant: 'contoso.com', active: true, shared: true }],
        sharedTokenStore: false
      }),
      azure: ok({
        azInstalled: true,
        accounts: [
          {
            user: 'avery.chen@contoso.com',
            tenant: 'contoso.com',
            tenantName: 'Contoso',
            subscription: 'Contoso Apps',
            active: true
          }
        ]
      })
    },
    // The native preview surface: every call is a no-op, so a pane renders without one.
    preview: {},
    skills: {
      list: ok(skills),
      source: (_project: string, id: string) =>
        Promise.resolve({
          ok: true,
          installed: true,
          content: id === 'secure-by-default' ? secureSkill : `---\nname: ${id}\ndescription: "Sample."\n---\n# ${id}\n`
        })
    },
    secrets: {
      list: ok(secrets)
    },
    // The sample app's local backend, running.
    local: {
      status: (projectId: string) => Promise.resolve(localStatus(projectId)),
      start: (projectId: string) => Promise.resolve(localStatus(projectId)),
      restart: (projectId: string) => Promise.resolve(localStatus(projectId)),
      logs: (projectId: string, limit = 500) => Promise.resolve(localLogs(projectId).slice(-limit)),
      users: ok(localUsers),
      identity: ok(localIdentity),
      entities: ok(seedOffer ? localEntities.map((entity) => ({ ...entity, rows: 0 })) : localEntities),
      rows: (_projectId: string, entity: string, offset: number, limit: number, orderBy?: string, desc?: boolean) =>
        Promise.resolve(localRows(entity, offset, limit, orderBy, desc)),
      storage: ok(seedOffer ? localFolders.map((folder) => ({ ...folder, files: 0, bytes: 0 })) : localFolders),
      seed: ok(localSeed),
      secrets: ok(localSecrets)
    },
    // What the app reads at launch: the sample settings.
    settings: {
      get: () => Promise.resolve(sampleSettings()),
      systemLanguage: () => Promise.resolve('en')
    },
    projects: {
      // Settings shows where new projects go.
      state: ok({ workspaceRoot: 'C:\\Users\\avery\\RayfinProjects', activeProjectId: null, projects: [] }),
      // New project: every name is free, and the Rayfin versions it offers.
      checkName: ok({ ok: true }),
      rayfinLines: ok(['2', '1']),
      files: {
        read: (_project: string, path: string) =>
          Promise.resolve(
            path in projectFiles
              ? { path, size: projectFiles[path].length, content: projectFiles[path] }
              : { path, size: 0, error: 'Not found' }
          ),
        tree: ok(fileTree(Object.keys(projectFiles)))
      }
    },
    fabric: {
      listWorkspaces: ok({ ok: true, workspaces: expensesWorkspaces }),
      listWorkspaceModels: (workspaceId: string) =>
        Promise.resolve({ ok: true, models: workspaceModels[workspaceId.toLowerCase()] ?? [] }),
      listWorkspaceData: (workspaceId: string) =>
        Promise.resolve({ ok: true, items: workspaceData[workspaceId.toLowerCase()] ?? [] }),
      projectSemanticModels: ok([
        { alias: 'spend', workspaceId: FINANCE_WS, itemId: SPEND_MODEL },
        { alias: 'budgets', workspaceId: FINANCE_WS, itemId: BUDGETS_MODEL }
      ])
    },
    // AI models: the sample user's Microsoft Foundry resources and their models.
    foundry: {
      resources: () =>
        Promise.resolve({
          ok: true,
          azInstalled: true,
          needsLogin: false,
          user: 'avery.chen@contoso.com',
          tenant: 'contoso.com',
          resources: foundryResources,
          readAt: Date.now()
        }),
      deployments: (id: string) =>
        Promise.resolve({ ok: true, needsLogin: false, deployments: foundryDeployments[id] ?? [] }),
      access: (id: string) => Promise.resolve(foundryAccess(id)),
      grant: ok({ ok: true, needsLogin: false, already: false }),
      tryModel: ok({
        ok: true,
        text: 'Hello! I’m GPT-5.4 mini, a fast, compact OpenAI model, running in Microsoft Foundry.',
        ms: 1240,
        promptTokens: 18,
        completionTokens: 22
      })
    },
    // Supporting items: the sample app's in the shots about them, none anywhere else.
    supportingItems: {
      list: ok(SHOT_SUPPORTING[SHOT]?.[0] ?? { available: false, on: false, items: [] }),
      fabric: ok(SHOT_SUPPORTING[SHOT]?.[1] ?? [])
    },
    deploy: {
      // The sample app's one deployment, deployed a couple of hours ago.
      list: () =>
        Promise.resolve([
          {
            workspaceName: 'Contoso Apps',
            name: 'Development',
            active: true,
            workspaceId: APPS_WS,
            itemId: EXPENSES_ITEM,
            hostingUrl: EXPENSES_URL,
            deployedAt: new Date(Date.now() - 2 * 3_600_000).toISOString()
          }
        ])
    },
    // The sample app's publish pipeline, and its run that waits at the pause.
    pipelines: {
      index: ok(samplePipelines),
      catalog: ok(samplePipelineCatalog),
      activity: ok(null),
      changed: ok(false),
      look: ok(undefined),
      onRun: () => noop
    },
    // The app gallery, read with the sample user's Azure CLI sign-in.
    gallery: {
      list: ok({ ok: true, apps: galleryApps, account: { user: 'avery.chen@contoso.com' } }),
      status: (apps: Array<{ id: string }>) =>
        Promise.resolve(apps.map((app) => galleryStatuses[app.id] ?? { id: app.id, unknown: true }))
    },
    team: {
      map: ok(sampleMap()),
      resources: (_id: string, requests: TeamResourceRequest[]) =>
        Promise.resolve({ ok: true, sources: sampleResources(requests) }),
      members: ok({
        ok: true,
        canManage: true,
        members: [
          { login: 'averychen', role: 'owner', pending: false },
          { login: 'amy', role: 'member', pending: false },
          { login: 'bo', role: 'member', pending: true, invitationId: 7 }
        ]
      }),
      health: ok({ ok: true, items: [{ id: 'pipeline', label: 'The pipeline is up to date', state: 'ok', repairable: false }] }),
      fabricAccess: ok({ ok: true, people: [] }),
      diff: ok({ ok: true, truncated: false, files: [] }),
      envStatus: ok(teamEnv),
      owners: ok(teamOwners),
      repos: ok(teamRepos),
      capacities: ok(teamCapacities),
      onProgress: () => () => {}
    },
    help: {
      grounding: ok(groundedHelp),
      prepare: ok(groundedHelp),
      loadHistory: ok(helpConversation),
      saveHistory: ok(undefined),
      clearHistory: ok(undefined),
      cancel: ok(undefined),
      onEvent: () => () => {},
      ask: ok({ text: '', actions: [], citations: [], elapsedMs: 0 })
    },
    // Collect training data: what the sample user recorded.
    training: {
      summary: ok(sampleTraining)
    }
  }
  const fallback = (target: Record<string, unknown>): unknown =>
    new Proxy(target, {
      get(obj, key: string) {
        if (key in obj) {
          const value = obj[key]
          return value && typeof value === 'object' ? fallback(value as Record<string, unknown>) : value
        }
        if (key.startsWith('on')) return () => () => {}
        return () => Promise.resolve(undefined)
      }
    })
  ;(window as unknown as { api: unknown }).api = fallback(api)
}

const project: StudioProject = {
  id: 'p1',
  name: 'Trip Logger',
  path: 'C:/team/trips/trips',
  addedAt: '',
  team: { workspaceId: sampleWorkspace.id, folder: 'trips', worktree: 'C:/team/trips' }
} as StudioProject

const teamStatus: TeamSessionStatus = {
  ok: true,
  branch: 'fabricator/averychen/trips-20261003-225801',
  // Published and waiting for a teammate's approval: the pull request is ready
  // for review, so its preview is deployed for the latest save.
  pr: {
    number: 42,
    url: 'https://example.invalid/pull/42',
    draft: false,
    state: 'open',
    title: 'Trips: Add a trip budget',
    author: 'averychen',
    headSha: 'a1b2c3d',
    approvals: 0
  },
  unpublished: 2,
  dirty: false,
  behind: 1,
  conflicted: false,
  requireReview: true,
  preview: {
    environment: 'preview/trips/averychen',
    state: 'success',
    url: 'https://example.invalid/trips',
    sha: 'a1b2c3d'
  },
  production: { environment: 'production/trips', state: 'success', url: 'https://example.invalid/trips' }
} as TeamSessionStatus

const rayfinUpdate: RayfinVersionInfo = {
  version: '1.35.1',
  latest: '1.36.2',
  upgradeAvailable: true,
  packages: [
    { name: '@microsoft/rayfin-cli', kind: 'cli', installed: '1.35.1', latest: '1.36.2', upgradable: true },
    { name: '@microsoft/rayfin-core', kind: 'sdk', installed: '1.35.1', latest: '1.36.2', upgradable: true },
    { name: '@microsoft/rayfin-client', kind: 'sdk', installed: '1.35.1', latest: '1.36.2', upgradable: true }
  ]
}

const noop = (): void => {}
const noopAsync = (): Promise<void> => Promise.resolve()

/** Search over the sample app, with "deploy" typed: the top hit, the docs, actions and Help. */
function SearchShot(): JSX.Element {
  const light = new URLSearchParams(location.search).get('theme') === 'light'
  const expenses = {
    id: 'p2',
    name: 'Contoso Expenses',
    path: 'C:\\Users\\avery\\RayfinProjects\\contoso-expenses',
    addedAt: '',
    workspace: APPS_WS,
    lastDeploy: { url: EXPENSES_URL, status: 'success' }
  } as StudioProject
  const search = workbenchSearch({
    project: expenses,
    projects: [expenses],
    teamWorkspaces: [],
    toolsReady: true,
    onProjectScreen: true,
    onHome: false,
    view: 'build',
    deployed: true,
    deploying: false,
    chatBusy: false,
    pending: { changed: true, files: 3 },
    autoDeploy: true,
    theme: light ? 'light' : 'dark',
    uiScale: 1,
    fabricSignedIn: true,
    canSignInToFabric: true,
    modKey: 'Ctrl',
    deployFailed: false,
    advisorIssues: 0,
    do: new Proxy({} as never, { get: () => noop })
  })
  return (
    <>
      <img
        src={light ? workbenchLight : workbenchDark}
        alt=""
        style={{ position: 'fixed', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }}
      />
      <TypeInto placeholder="Search for projects, actions and docs…" text="deploy">
        <Spotlight
          onClose={noop}
          {...search}
          openUrl={noop}
          help={{
            available: true,
            context: {},
            onUnavailable: noop,
            onOpen: noop,
            onAction: noop,
            onReportIssue: noop
          }}
          modKey="Ctrl"
        />
      </TypeInto>
    </>
  )
}

const plan: ChatPlanArtifact = {
  id: 'plan-contoso-approvals',
  phase: 'review',
  summary:
    'I found the expense model, dashboard, and form flow. This plan adds manager approval without changing how Avery Chen submits expenses.',
  content: [
    '# Add manager approvals',
    '',
    '## Plan',
    '',
    '1. Add an approval status, approver, and decision comment to `Expense`.',
    '2. Update the expense list so pending, approved, and rejected items are easy to scan.',
    '3. Allow only managers to approve or reject an expense with a comment.',
    '4. Add Approve and Reject buttons to each pending expense.',
    '5. Show pending approvals on the dashboard for managers.'
  ].join('\n'),
  actions: ['interactive', 'autopilot', 'autopilot_fleet', 'exit_only'],
  recommendedAction: 'autopilot_fleet',
  todos: [
    {
      id: 'expense-status',
      title: 'Add status, approver, and decision comment fields to Expense',
      status: 'pending'
    },
    {
      id: 'manager-permissions',
      title: 'Let only managers approve or reject expenses',
      status: 'pending'
    },
    {
      id: 'approval-actions',
      title: 'Add Approve and Reject buttons with a comment',
      status: 'pending'
    },
    {
      id: 'dashboard-queue',
      title: 'Show pending approvals on the dashboard',
      status: 'pending'
    },
    {
      id: 'sample-data',
      title: 'Seed Contoso Expenses with realistic approval examples',
      status: 'pending'
    }
  ],
  dependencies: [
    { todoId: 'manager-permissions', dependsOn: 'expense-status' },
    { todoId: 'approval-actions', dependsOn: 'manager-permissions' },
    { todoId: 'dashboard-queue', dependsOn: 'approval-actions' },
    { todoId: 'sample-data', dependsOn: 'expense-status' }
  ],
  questions: []
}

/** A completed setup: every tool installed, both accounts connected. */
const setupDoctor: DoctorReport = {
  ready: true,
  tools: [
    tool('node', 'Node.js', '24.13.0'),
    tool('npm', 'npm', '11.16.0'),
    tool('git', 'Git', '2.49.0'),
    { ...tool('az', 'Azure CLI', '2.83.0'), required: false },
    { ...tool('gh', 'GitHub CLI (gh)', '2.95.0'), required: false },
    // Setup lists the bundled local backend.
    { ...tool('rayfin-local', 'Local backend', '0.2.0'), required: false }
  ]
}

const setupAuth: AuthStatus = {
  copilot: { signedIn: true, user: 'averychen', host: 'github.com' },
  rayfin: { signedIn: true, user: 'avery.chen@contoso.com' },
  az: { signedIn: true, user: 'avery.chen@contoso.com' }
}

const groundedHelp = {
  sourceReady: true,
  docsReady: true,
  notesReady: true,
  reference: 'v1.11.0',
  pinned: true
}

/**
 * One finished Help exchange: publishing that failed, diagnosed from the journal
 * and the docs, with the button that fixes it. `savedAt` is empty so the shot
 * doesn't show the "picking up where you left off" seam.
 */
const helpConversation = {
  savedAt: '',
  data: [
    {
      id: 'ask-1',
      question: 'why couldn’t I publish my app?',
      attachments: [],
      answer:
        'Your Fabric sign-in expired part way through publishing, so Fabricator could not upload the app.\n\n' +
        'Publishing stopped with "The access token has expired". The published Contoso Expenses still runs the version you published on Tuesday — nothing was lost.\n\n' +
        '1. In the account menu, select **Refresh Fabric authentication** and finish signing in.\n' +
        '2. In the app bar, select **Try again**.\n\n' +
        'If it stops again at the same point, the workspace may no longer be assigned to a Fabric capacity. ' +
        'See [Publishing and Fabric problems](https://spatney.github.io/rayfin-fabricator/docs/troubleshooting/deploy).',
      tools: [
        { id: 't1', name: 'read', title: 'Read the activity journal', status: 'done' },
        { id: 't2', name: 'grep', title: 'Searched the documentation for "access token has expired"', status: 'done' },
        { id: 't3', name: 'read', title: 'Read troubleshooting/deploy', status: 'done' }
      ],
      actions: [{ id: 'refresh-fabric-auth', label: 'Refresh Fabric authentication' }],
      citations: [
        {
          title: 'Publishing and Fabric problems',
          url: 'https://spatney.github.io/rayfin-fabricator/docs/troubleshooting/deploy'
        }
      ],
      status: 'done',
      elapsedMs: 6300
    }
  ]
}

/** Clicks `selector` once the shot has rendered, to open a menu or popover. */
function Open({ selector, children }: { selector: string; children: ReactNode }): JSX.Element {
  useEffect(() => {
    const id = window.setTimeout(() => document.querySelector<HTMLElement>(selector)?.click(), 300)
    return () => window.clearTimeout(id)
  }, [selector])
  return <>{children}</>
}

/**
 * Clicks each selector in turn once the shot has rendered (a menu, then a list in it), then
 * takes the focus off, so the capture shows no caret or focus ring.
 */
function Steps({ clicks, children }: { clicks: string[]; children: ReactNode }): JSX.Element {
  const key = clicks.join('|')
  useEffect(() => {
    const selectors = key.split('|')
    const timers = selectors.map((selector, i) =>
      window.setTimeout(
        () => {
          const [css, text] = selector.split('::')
          const target = text
            ? [...document.querySelectorAll<HTMLElement>(css)].find((el) =>
                el.textContent?.includes(text)
              )
            : document.querySelector<HTMLElement>(css)
          target?.click()
          if (i === selectors.length - 1) {
            window.setTimeout(() => (document.activeElement as HTMLElement | null)?.blur(), 250)
          }
        },
        300 + i * 400
      )
    )
    return () => timers.forEach((t) => window.clearTimeout(t))
  }, [key])
  return <>{children}</>
}

/** The Build chat's composer, chat-wide beside an empty preview, with its plugins and model
 *  picker and any Fabric data waiting to go with the next message.
 *  `plugins` are on; `workIq` offers Work IQ, as its experiment does,
 *  and `servers` are the MCP servers the user added. */
function ComposerPicker({
  value,
  data,
  models,
  plugins = [],
  workIq = false,
  servers = []
}: {
  value: ModelSelection
  data?: DataSource[]
  models?: ModelSource[]
  plugins?: string[]
  workIq?: boolean
  servers?: McpServer[]
}): JSX.Element {
  const [selection, setSelection] = useState(value)
  const [on, setOn] = useState(plugins)
  return (
    <div style={{ flex: 1, display: 'grid', gridTemplateColumns: '720px 1fr' }}>
      <div className="chat" style={{ justifyContent: 'flex-end' }}>
        <div className="composer">
          <div className="composer-box">
            {data && (
              <DataTray
                sources={data}
                models={models}
                onOpen={noop}
                onRemove={noop}
                onRemoveModel={noop}
              />
            )}
            <div className="composer-input-sizer" data-replicated-value="">
              <textarea
                className="composer-input"
                rows={1}
                placeholder={
                  data && models?.length
                    ? 'Say what to build with these, or just press Enter to add them'
                    : data
                      ? 'Say what to build with this data, or just press Enter to connect it'
                      : 'Message Fabricator about Contoso Expenses…'
                }
                readOnly
              />
            </div>
            <div className="composer-actions">
              <div className="composer-left">
                <AddMenu
                  attaching={false}
                  onImage={noop}
                  onConnectData={noop}
                  onConnectModels={noop}
                  onBrowse={noop}
                />
                <PluginsMenu
                  plugins={offeredPlugins({ workIq })}
                  servers={servers}
                  on={on}
                  // Every app but a team app offers Supporting items.
                  supportingItems
                  onToggle={(id, value) =>
                    setOn((ids) => (value ? [...ids, id] : ids.filter((i) => i !== id)))
                  }
                  onManageServers={noop}
                  onMakeTool={noop}
                  onLearnMore={noop}
                />
                <ModelPicker value={selection} disabled={false} onChange={setSelection} tiers onManageKeys={noop} />
              </div>
            </div>
          </div>
        </div>
      </div>
      <div style={{ borderLeft: '1px solid var(--border)', background: 'var(--bg-elev)' }} />
    </div>
  )
}

/**
 * Add data and AI on Fabric data: the sample app deploys to Contoso Apps and connected data
 * from Finance analytics an hour ago, so both are recent. The shot opens Finance analytics,
 * where the app already connects a warehouse and a semantic model, and picks a semantic model
 * for DAX queries and questions, a lakehouse and a data agent.
 */
function ConnectDataShot(): JSX.Element {
  useState(() => {
    localStorage.setItem('fabricator.data.workspaces', JSON.stringify([{ id: FINANCE_WS, at: Date.now() - 3_600_000 }]))
    const api = window.api as unknown as { fabric: Record<string, unknown> }
    api.fabric.listWorkspaces = ok({ ok: true, workspaces: dataWorkspaces })
    return null
  })
  return (
    <Steps
      clicks={[
        '.cn-option::Finance analytics',
        '.cn-row::Travel spend',
        '.cn-use::Questions',
        '.cn-row::Raw transactions',
        '.cn-row::Ask Finance'
      ]}
    >
      <ConnectDialog
        project={expensesApp}
        appWorkspaces={[{ workspace: APPS_WS, at: Date.now() - 2 * 3_600_000 }]}
        onClose={noop}
        onAdd={noop}
      />
    </Steps>
  )
}

/**
 * Add data and AI on AI models: the sample user's models. `access` selects a model they can't
 * call yet; otherwise the shot picks gpt-5.4-mini and tries it.
 */
function AiModelsShot({ access = false }: { access?: boolean }): JSX.Element {
  return (
    <Steps clicks={access ? ['.cn-item::gpt-4.1-mini'] : ['.cn-row::gpt-5.4-mini', '.cn-try-send']}>
      <ConnectDialog
        project={expensesApp}
        tab="models"
        onClose={noop}
        onAdd={noop}
        onOpenAccounts={noop}
      />
    </Steps>
  )
}

/** Settings, either as it opens or at the Experiments section with all its switches off. */
function SettingsShot({ experiments = false }: { experiments?: boolean }): JSX.Element {
  const modal = (
    <SettingsModal
      settings={sampleSettings()}
      versions={{ app: '1.21.0', tauri: '2.11.3', webview2: '154.0.4258.62', copilot: '1.0.96' }}
      onChange={noop}
      onClose={noop}
      onManageAccounts={noop}
      onManageKeys={noop}
      onManageMcpServers={noop}
      onManageChatDefaults={noop}
      onManageCustomInstructions={noop}
      onReviewSetup={noop}
    />
  )
  return experiments ? (
    <Steps clicks={['.settings-nav a[href$="-experiments"]']}>{modal}</Steps>
  ) : (
    <Unfocused>{modal}</Unfocused>
  )
}

/**
 * Takes the focus off what a dialog focused as it opened: opened with the mouse, it draws no
 * focus ring, but a page nobody has touched yet does.
 */
function Unfocused({ children }: { children: ReactNode }): JSX.Element {
  useEffect(() => {
    const id = window.setTimeout(() => (document.activeElement as HTMLElement | null)?.blur(), 400)
    return () => window.clearTimeout(id)
  }, [])
  return <>{children}</>
}

/**
 * Accounts with the sample user signed in to each service, as it opens from the account menu,
 * or `providers` scrolled to Model providers: an Anthropic key saved, OpenAI's key being added.
 */
function AccountsShot({ providers = false }: { providers?: boolean }): JSX.Element {
  const accounts = (
    <AccountsModal
      auth={setupAuth}
      onAuthChanged={noop}
      fabric={{
        busy: false,
        signingIn: false,
        signingOut: false,
        canRefresh: !providers,
        canSignIn: true,
        onSignIn: noop,
        onSignOut: noop,
        onRefresh: noop
      }}
      modelProviders={{ focus: providers }}
      onReviewSetup={noop}
      onClose={noop}
    />
  )
  return providers ? (
    <Steps clicks={['[aria-label="Add your OpenAI API key"]']}>{accounts}</Steps>
  ) : (
    <Unfocused>{accounts}</Unfocused>
  )
}

/**
 * Types `text` into the input that shows `placeholder` once it renders, then takes the focus
 * off it, so the capture shows no caret or focus ring.
 */
function TypeInto({
  placeholder,
  text,
  children
}: {
  placeholder: string
  text: string
  children: ReactNode
}): JSX.Element {
  useEffect(() => {
    const id = window.setInterval(() => {
      const input = document.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)
      if (!input) return
      window.clearInterval(id)
      // React ignores a plain `input.value =` on a controlled input: use the native setter and
      // fire the `input` event typing would.
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, text)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.blur()
    }, 100)
    return () => window.clearInterval(id)
  }, [placeholder, text])
  return <>{children}</>
}

/**
 * A Rayfin 1.36 publish of the sample app, as `rayfin up` streams it, timed so the
 * capture (10 s of virtual time) lands in the build.
 */
const DEPLOY_LOG: Array<[number, string]> = [
  [0, 'Publishing Contoso Expenses to Fabric…\n'],
  [600, '👀 Found Rayfin project root: C:\\Users\\avery\\RayfinProjects\\contoso-expenses\n'],
  [2500, '[rayfin] license: Checking user license\n'],
  [3200, '[rayfin] dependencies: Inspecting project dependencies\n[rayfin] workspace: Resolving workspace\n'],
  [3500, '[rayfin] item: Resolving Rayfin item\n[rayfin] target: Resolving workload endpoint\n'],
  [4200, '[rayfin] settings: Applying runtime settings\n'],
  [4700, '[rayfin] data: Applying database configuration\n'],
  [6000, '[rayfin] persist: Recording deployment\n[rayfin] static: Deploying static content\n']
]

/** The publish screen in a preview-sized frame, fed the sample publish's log. */
function Deploying(): JSX.Element {
  const [log, setLog] = useState<string[]>([])
  useEffect(() => {
    const timers = DEPLOY_LOG.map(([at, chunk]) => window.setTimeout(() => setLog((l) => [...l, chunk]), at))
    return () => timers.forEach((t) => window.clearTimeout(t))
  }, [])
  return (
    <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      {/* Headless time runs ahead of CSS transitions: show the bar where it is. */}
      <style>{'.dstage-bar > span { transition: none !important; }'}</style>
      <div
        style={{
          width: 760,
          height: 720,
          display: 'flex',
          flexDirection: 'column',
          border: '1px solid var(--border)',
          borderRadius: 10,
          overflow: 'hidden'
        }}
      >
        <DeployStage log={log} name="Contoso Expenses" />
      </div>
    </div>
  )
}

/** The sample app failing to publish on a Fabric feature its tenant hasn't turned on, as Rayfin 1.36 reports it. */
const FAILED_DEPLOY_LOG = [
  'Publishing Contoso Expenses to Fabric…\n',
  '[rayfin] license: Checking user license\n',
  '[rayfin] dependencies: Inspecting project dependencies\n',
  '[rayfin] workspace: Resolving workspace\n',
  '[rayfin] item: Resolving Rayfin item\n',
  '[rayfin] target: Resolving workload endpoint\n',
  '[rayfin] settings: Applying runtime settings\n',
  '\n❌ Deployment failed: Runtime settings sync failed: 400 Bad Request\n',
  '   Details: The PostgreSQLDatabase feature is not enabled.\n'
]

/** The preview after that publish failed: Ray above it, offering to find out why. */
function DeployFailed(): JSX.Element {
  const app = {
    id: 'p2',
    name: 'Contoso Expenses',
    path: 'C:/Users/avery/RayfinProjects/contoso-expenses',
    addedAt: '',
    lastDeploy: { url: 'https://contoso-expenses-1a2b3c4d5e-westus.webapp.fabricapps.net', status: 'success' }
  } as StudioProject
  return (
    <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div
        style={{
          width: 900,
          height: 560,
          display: 'flex',
          flexDirection: 'column',
          border: '1px solid var(--border)',
          borderRadius: 10,
          overflow: 'hidden'
        }}
      >
        <PreviewPane
          project={app}
          deploy={{
            running: false,
            log: FAILED_DEPLOY_LOG,
            result: { ok: false, outcome: 'error', error: '❌ Deployment failed: Runtime settings sync failed: 400 Bad Request' }
          }}
          focused={false}
          onToggleFocus={noop}
          onDiagnoseDeploy={noop}
          onRefreshAuth={noop}
        />
      </div>
    </div>
  )
}

/** The sample app, deployed to its Contoso Apps workspace. */
const expensesApp: StudioProject = {
  id: 'p2',
  name: 'Contoso Expenses',
  path: 'C:/Users/avery/RayfinProjects/contoso-expenses',
  addedAt: '',
  workspace: APPS_WS,
  workspaceName: 'Contoso Apps',
  lastDeploy: {
    url: EXPENSES_URL,
    portalUrl: `https://app.fabric.microsoft.com/groups/${APPS_WS}/appbackends/${EXPENSES_ITEM}`,
    status: 'success'
  }
}

/**
 * The app bar's publish control, its panel open on the sample app's Development
 * published app: live, nothing waiting, signed in, and publishing after each chat turn off,
 * the default.
 */
function Deployments(): JSX.Element {
  const app: StudioProject = { ...expensesApp, deploymentNames: { [APPS_WS]: 'Development' } }
  return (
    <header className="app-bar">
      <div className="app-bar-row">
        <div className="app-bar-start" />
        <div className="app-bar-center" />
        <div className="app-bar-end">
          <Open selector=".dep-select">
            <DeploymentsControl
              project={app}
              running={false}
              pending={{ changed: false, files: 0 }}
              onCreate={noop}
              onRedeploy={noop}
              onSwitch={() => Promise.resolve({ ok: true, outcome: 'success' })}
              onChanged={noop}
              account={{ user: 'avery.chen@contoso.com', tenant: 'Contoso' }}
              onManageAccounts={noop}
              onSignIn={noop}
              autoDeploy={{ on: false, onChange: noop }}
            />
          </Open>
          <div className="app-bar-global">
            <AccountMenu
              signedIn
              user="avery.chen@contoso.com"
              tenant="Contoso"
              busy={false}
              signingIn={false}
              signingOut={false}
              refreshing={false}
              canRefresh
              canSignIn
              onSignIn={noop}
              onSignOut={noop}
              onRefresh={noop}
              onOpenSettings={noop}
            />
          </div>
        </div>
      </div>
    </header>
  )
}

/** The sample app's publish pipeline: in the editor, or its run that waits at the pause. */
function Pipeline({ view }: { view: 'editor' | 'run' }): JSX.Element | null {
  const { control, dialog } = usePipelines(expensesApp, noop)
  const loaded = !!control?.data
  useEffect(() => {
    if (loaded) control?.open(view === 'run' ? { run: pilotRun } : { id: pilotFirst.id })
  }, [loaded, view])
  return dialog
}

/**
 * The account menu, open from the avatar beside the sample app's deployment control: the
 * signed-in Fabric account, Settings and the account's actions. Opening it focuses its first item,
 * which a mouse click wouldn't show, so the shot hides the focus styling.
 */
function AccountMenuShot(): JSX.Element {
  const app: StudioProject = { ...expensesApp, deploymentNames: { [APPS_WS]: 'Development' } }
  return (
    <header className="app-bar">
      <style>{'.account-pop .account-item:focus-visible { outline: none; background: transparent; }'}</style>
      <div className="app-bar-row">
        <div className="app-bar-start" />
        <div className="app-bar-center" />
        <div className="app-bar-end">
          <DeploymentsControl
            project={app}
            running={false}
            pending={{ changed: false, files: 0 }}
            onCreate={noop}
            onRedeploy={noop}
            onSwitch={() => Promise.resolve({ ok: true, outcome: 'success' })}
            onChanged={noop}
          />
          <div className="app-bar-global">
            <Open selector=".account-trigger">
              <AccountMenu
                signedIn
                user="avery.chen@contoso.com"
                tenant="Contoso"
                busy={false}
                signingIn={false}
                signingOut={false}
                refreshing={false}
                canRefresh
                canSignIn
                onSignIn={noop}
                onSignOut={noop}
                onRefresh={noop}
                onOpenSettings={noop}
              />
            </Open>
          </div>
        </div>
      </div>
    </header>
  )
}

/**
 * Blueprint, filling the window as it fills the Build area: the Architecture view of the sample
 * app, with `view="data"` its Data model view, or with `view="local-data"` its Data view of the
 * sample app's local data.
 */
function Blueprint({
  view = 'architecture'
}: {
  view?: 'architecture' | 'data' | 'local-data' | 'supporting'
}): JSX.Element {
  // Blueprint opens on the view last chosen for the project.
  localStorage.setItem(`rayfin.model.view.${expensesApp.id}`, view)
  return (
    <div className="workbench" style={{ flex: 1 }}>
      <main className="content">
        <div className="project-pane">
          <BlueprintTab
            project={expensesApp}
            refreshKey={0}
            onOpenFile={noop}
            onSendToChat={noop}
            onOpenSecrets={noop}
            fabricUser="avery.chen@contoso.com"
          />
        </div>
      </main>
    </div>
  )
}

/**
 * The preview of the sample app running on this computer, in a preview-sized frame: its
 * toolbar with Local and Published, and the running local backend, with Output selected
 * unless `output` is false. Output itself opens in the terminal panel, which this frame
 * leaves out.
 */
function LocalPreview({ output = true }: { output?: boolean }): JSX.Element {
  const local = useLocalBackend(expensesApp.id)
  const pane = (
    <PreviewPane
      project={expensesApp}
      deploy={undefined}
      local={local}
      view="local"
      onViewChange={noop}
      onDiagnoseLocal={noop}
      onSendToChat={noop}
      focused={false}
      onToggleFocus={noop}
    />
  )
  return (
    <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div
        style={{
          width: 900,
          height: 560,
          display: 'flex',
          flexDirection: 'column',
          border: '1px solid var(--border)',
          borderRadius: 10,
          overflow: 'hidden'
        }}
      >
        {output ? <Steps clicks={['.local-output-btn']}>{pane}</Steps> : pane}
      </div>
    </div>
  )
}

/** The sample app's dashboard, as the preview shows it, in the capture's theme. */
function sampleAppPage(light: boolean): string {
  const c = light
    ? {
        bg: '#f4f5f7',
        card: '#ffffff',
        line: '#e2e5ea',
        txt: '#1b1e24',
        dim: '#5d6573',
        tile: '#e8eef8'
      }
    : {
        bg: '#1c1e23',
        card: '#23262c',
        line: '#383c44',
        txt: '#f1f3f6',
        dim: '#a3a9b4',
        tile: '#2c3038'
      }
  const bar = (name: string, pct: number, color: string, amount: string): string =>
    `<div class="bar"><span>${name}</span><div class="track"><i style="width:${pct}%;background:${color}"></i></div><b>${amount}</b></div>`
  return `<!doctype html><html><head><style>
    html{overflow:hidden}
    body{margin:0;font:14px/1.45 "Segoe UI",system-ui,sans-serif;background:${c.bg};color:${c.txt}}
    header{display:flex;align-items:center;gap:14px;padding:16px 22px;border-bottom:1px solid ${c.line}}
    .logo{width:40px;height:40px;border-radius:8px;background:#1f6fd1;color:#fff;display:grid;place-items:center;font-size:18px}
    .name{font-size:20px;font-weight:600}.who{color:${c.dim};font-size:13px}
    main{padding:22px;display:grid;gap:18px}
    .card{background:${c.card};border:1px solid ${c.line};border-radius:12px;padding:18px 22px}
    .cap{color:${c.dim};font-size:13px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;margin-bottom:12px}
    .total{display:flex;align-items:center;gap:16px}
    .spark{width:50px;height:50px;border-radius:8px;background:${c.tile};color:#3b8ef0;display:grid;place-items:center;font-size:22px}
    .amount{font-size:32px;font-weight:700;letter-spacing:.01em}.count{color:${c.dim}}
    .bar{display:grid;grid-template-columns:76px 1fr 84px;align-items:center;gap:10px;margin:12px 0}
    .bar span{color:${c.dim};text-align:right}.bar b{font-weight:500;font-size:13px;color:${c.dim}}
    .track i{display:block;height:24px;border-radius:2px}
    .row{display:flex;align-items:center;justify-content:space-between}
    .search{flex:1;border:1px solid ${c.line};border-radius:8px;padding:9px 12px;color:${c.dim};margin-right:12px}
    button{border:0;border-radius:8px;padding:10px 16px;background:#1f6fd1;color:#fff;font:inherit;font-weight:600}
  </style></head><body>
    <header><div class="logo">&#9636;</div><div><div class="name">Team Expenses</div><div class="who">avery.chen@contoso.com</div></div></header>
    <main>
      <section class="card"><div class="cap">Total spent · October 2026</div>
        <div class="total"><div class="spark">&#8599;</div><div><div class="amount" id="total">$2,352.64</div><div class="count">12 expenses this month</div></div></div></section>
      <section class="card" id="chart"><div class="cap">Spending by category · October 2026</div>
        ${bar('Travel', 82, '#1f6fd1', '$1,652.50')}${bar('Meals', 7, '#e07b00', '$129.15')}${bar('Software', 22, '#8b5cf6', '$448.00')}${bar('Office', 6, '#16a34a', '$122.99')}</section>
      <section class="card"><div class="cap">Recent expenses</div><div class="row"><div class="search">Search notes</div><button>Add expense</button></div></section>
    </main></body></html>`
}

/** A small picture for a chip: `draw` paints it on a card in the capture's theme. */
function chipPicture(
  draw: (ctx: CanvasRenderingContext2D, ink: string) => void,
  w = 160,
  h = 90
): string {
  const light = new URLSearchParams(location.search).get('theme') === 'light'
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) return ''
  ctx.fillStyle = light ? '#ffffff' : '#23262c'
  ctx.fillRect(0, 0, w, h)
  draw(ctx, light ? '#1b1e24' : '#f1f3f6')
  return canvas.toDataURL('image/png')
}

/** The sample app's dashboard in the preview with Touch Up on: run the real agent, pick the
 *  total and the chart, and rest the pointer on a bar. */
function touchUpIn(frame: HTMLIFrameElement): void {
  type Agent = { set: (mode: string, origin: string | null, options: unknown) => void }
  const win = frame.contentWindow as
    (Window & typeof globalThis & { __fabricatorPick?: Agent }) | null
  const doc = frame.contentDocument
  if (!win || !doc) return
  win.eval(pickAgent)
  win.__fabricatorPick?.set('direct', null, {
    armed: true,
    on: true,
    theme: readFabricatorTheme(),
    picks: []
  })
  const at = (el: Element | null, type: string): void => {
    if (!el) return
    const r = el.getBoundingClientRect()
    el.dispatchEvent(
      new win.PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        button: 0,
        clientX: r.left + r.width / 2,
        clientY: r.top + r.height / 2
      })
    )
  }
  at(doc.getElementById('total'), 'pointerdown')
  at(doc.getElementById('chart'), 'pointerdown')
  at(doc.querySelector('#chart .bar:nth-of-type(3)'), 'pointermove')
  // The capture shows where things land, not a badge popping in or the outline on its way.
  const shadow = (
    win.__fabricatorPick as unknown as { __test?: { shadow: () => ShadowRoot | null } }
  )?.__test?.shadow()
  const still = doc.createElement('style')
  still.textContent = '*{animation:none!important;transition:none!important}'
  shadow?.appendChild(still)
}

/** The sample app in a frame laid over the preview's body, where the native surface would be. */
function SampleAppOverPreview({
  onReady
}: {
  onReady: (frame: HTMLIFrameElement) => void
}): JSX.Element | null {
  const light = new URLSearchParams(location.search).get('theme') === 'light'
  const [box, setBox] = useState<DOMRect | null>(null)
  // Headless Edge lays the page out smaller than the window it captures, then grows it.
  useEffect(() => {
    const measure = (): void => {
      const body = document.querySelector('.preview-body')
      if (body) setBox(body.getBoundingClientRect())
    }
    const id = window.setTimeout(measure, 300)
    window.addEventListener('resize', measure)
    return () => {
      window.clearTimeout(id)
      window.removeEventListener('resize', measure)
    }
  }, [])
  if (!box) return null
  return (
    <iframe
      title="Team Expenses"
      srcDoc={sampleAppPage(light)}
      onLoad={(event) => onReady(event.currentTarget)}
      style={{
        position: 'fixed',
        left: box.left,
        top: box.top,
        width: box.width,
        height: box.height,
        border: 0
      }}
    />
  )
}

/**
 * Touch Up on the sample app running on this computer: two picks in the preview and in the
 * composer, with a clip beside them and a request typed, and the pointer resting on a bar.
 */
function TouchUpShot(): JSX.Element {
  const local = useLocalBackend(expensesApp.id)
  const [selection, setSelection] = useState<ModelSelection>({
    model: 'claude-opus-5.5',
    effort: 'high',
    autoTier: '',
    contextTier: ''
  })
  const [pictures] = useState(() => ({
    total: chipPicture((ctx, ink) => {
      ctx.fillStyle = ink
      ctx.font = 'bold 30px Segoe UI'
      ctx.fillText('$2,352.64', 12, 56)
    }),
    chart: chipPicture((ctx) => {
      ;[
        ['#1f6fd1', 120],
        ['#e07b00', 18],
        ['#8b5cf6', 40],
        ['#16a34a', 14]
      ].forEach(([color, w], i) => {
        ctx.fillStyle = String(color)
        ctx.fillRect(20, 10 + i * 19, Number(w), 13)
      })
    }),
    clip: chipPicture((ctx, ink) => {
      ctx.globalAlpha = 0.25
      ctx.fillStyle = ink
      ctx.fillRect(10, 12, 140, 22)
      ctx.globalAlpha = 1
      ctx.fillStyle = '#1f6fd1'
      ctx.fillRect(112, 50, 38, 26)
    })
  }))
  const picks: PickedElement[] = [
    {
      id: 'k1',
      n: 1,
      target: {
        label: 'Text · $2,352.64',
        role: 'text',
        tag: 'div',
        selector: '#total',
        route: '/',
        box: { w: 160, h: 46 }
      },
      shot: { path: 'C:/tmp/k1.png', thumb: pictures.total }
    },
    {
      id: 'k2',
      n: 2,
      target: {
        label: 'Card · Spending by category · October 2026',
        role: 'card',
        tag: 'section',
        selector: '#chart',
        route: '/',
        box: { w: 720, h: 230 }
      },
      shot: { path: 'C:/tmp/k2.png', thumb: pictures.chart }
    }
  ]
  const touchUp: TouchUp = {
    available: true,
    on: true,
    picks,
    toggle: noop,
    stop: noop,
    remove: noop,
    focus: noop,
    setShot: noop,
    trace: () => Promise.resolve(null),
    buildTurn: () => Promise.resolve(null),
    finishSend: noop
  }
  const note = 'Make the total in 1 larger, and sort the bars in 2 from highest to lowest'
  return (
    // A fixed width: headless Edge lays the page out narrower than the window it captures, and the
    // frame over the preview keeps the size it was measured at. Crop to the two columns.
    <div style={{ flex: 1, display: 'grid', gridTemplateColumns: '600px 810px', minHeight: 0 }}>
      <div className="chat" style={{ justifyContent: 'flex-end' }}>
        <div className="composer">
          <div className="composer-box">
            <PickTray picks={picks} onRemove={noop} onOpen={noop} />
            <div className="chat-attachments">
              <div className="chat-attachment">
                <button type="button" className="chat-attachment-open">
                  <img src={pictures.clip} alt="Screenshot to send" />
                </button>
              </div>
            </div>
            <div className="composer-input-sizer" data-replicated-value={note}>
              <div className="composer-highlight" aria-hidden="true">
                {note}{' '}
              </div>
              <textarea className="composer-input" rows={1} value={note} readOnly />
            </div>
            <div className="composer-actions">
              <div className="composer-left">
                <AddMenu
                  attaching={false}
                  onImage={noop}
                  onConnectData={noop}
                  onConnectModels={noop}
                  onBrowse={noop}
                />
                <ModelPicker
                  value={selection}
                  disabled={false}
                  onChange={setSelection}
                  tiers
                  onManageKeys={noop}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          minHeight: 0,
          borderLeft: '1px solid var(--border)'
        }}
      >
        <PreviewPane
          project={expensesApp}
          deploy={undefined}
          local={local}
          view="local"
          onViewChange={noop}
          onDiagnoseLocal={noop}
          onSendToChat={noop}
          focused={false}
          onToggleFocus={noop}
          touchUp={touchUp}
        />
        <SampleAppOverPreview onReady={touchUpIn} />
      </div>
    </div>
  )
}

/** The workbench screenshot's preview: the published sample app, below its toolbar. */
function sampleAppClip(source: string): Promise<string> {
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => {
      const w = img.naturalWidth
      const h = img.naturalHeight
      const [x, y, cw, ch] = [w * 0.503, h * 0.095, w * 0.487, h * 0.6]
      const canvas = document.createElement('canvas')
      canvas.width = Math.round(cw)
      canvas.height = Math.round(ch)
      canvas.getContext('2d')?.drawImage(img, x, y, cw, ch, 0, 0, canvas.width, canvas.height)
      resolve(canvas.toDataURL('image/png'))
    }
    img.src = source
  })
}

/**
 * Drawing on a clip of the sample app: an arrow at the month's total, a box round the Meals
 * bar and a yellow underline, drawn with the pointer as a person would.
 */
function TouchUpDrawShot(): JSX.Element {
  const light = new URLSearchParams(location.search).get('theme') === 'light'
  const [clip, setClip] = useState<string | null>(null)
  useEffect(() => {
    void sampleAppClip(light ? workbenchLight : workbenchDark).then(setClip)
  }, [light])
  useEffect(() => {
    if (!clip) return
    let alive = true
    const wait = (ms: number): Promise<void> =>
      new Promise((resolve) => window.setTimeout(resolve, ms))
    const draw = async (): Promise<void> => {
      await wait(900)
      const ink = document.querySelector('.markup-ink')
      if (!ink || !alive) return
      const r = ink.getBoundingClientRect()
      const point = (fx: number, fy: number): { clientX: number; clientY: number } => ({
        clientX: r.left + r.width * fx,
        clientY: r.top + r.height * fy
      })
      const key = async (k: string): Promise<void> => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }))
        await wait(120)
      }
      const stroke = async (path: [number, number][]): Promise<void> => {
        const [first, ...rest] = path
        ink.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            button: 0,
            pointerId: 1,
            ...point(...first)
          })
        )
        for (const p of rest)
          ink.dispatchEvent(
            new PointerEvent('pointermove', { bubbles: true, pointerId: 1, ...point(...p) })
          )
        const last = rest[rest.length - 1] ?? first
        ink.dispatchEvent(
          new PointerEvent('pointerup', { bubbles: true, pointerId: 1, ...point(...last) })
        )
        await wait(120)
      }
      // An arrow at the month's total, a box round the Meals bar, and a yellow underline.
      await key('a')
      await stroke([
        [0.7, 0.2],
        [0.55, 0.26],
        [0.37, 0.325]
      ])
      await key('b')
      await stroke([
        [0.06, 0.685],
        [0.2, 0.72],
        [0.3, 0.748]
      ])
      await key('p')
      await key('2')
      const wave: [number, number][] = []
      for (let i = 0; i <= 24; i++) wave.push([0.14 + i * 0.0088, 0.44 + Math.sin(i / 2) * 0.004])
      await stroke(wave)
      ;(document.activeElement as HTMLElement | null)?.blur()
    }
    void draw()
    return () => {
      alive = false
    }
  }, [clip])
  return (
    <>
      <img
        src={light ? workbenchLight : workbenchDark}
        alt=""
        style={{ position: 'fixed', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }}
      />
      {clip && <ImageMarkup src={clip} label="Screenshot" onDone={noop} onCancel={noop} />}
    </>
  )
}

/** Choose `value` in the `<select>` labelled `label` once it offers it, as a person would. */
function choose(label: string, value: string): Promise<void> {
  return new Promise((resolve) => {
    const id = window.setInterval(() => {
      const select = [...document.querySelectorAll('label')].find((l) => l.textContent === label)
        ?.control as HTMLSelectElement | null | undefined
      if (!select || select.disabled || ![...select.options].some((o) => o.value === value)) return
      window.clearInterval(id)
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(
        select,
        value
      )
      select.dispatchEvent(new Event('change', { bubbles: true }))
      resolve()
    }, 100)
  })
}

/** Wait for `selector`, then click it. */
function clickWhen(selector: string): Promise<void> {
  return new Promise((resolve) => {
    const id = window.setInterval(() => {
      const el = document.querySelector<HTMLElement>(selector)
      if (!el || (el as HTMLButtonElement).disabled) return
      window.clearInterval(id)
      el.click()
      resolve()
    }, 100)
  })
}

/** Type `text` into the input labelled `label`, the way TypeInto does. */
function typeInto(label: string, text: string): void {
  const input = [...document.querySelectorAll('label')].find((l) => l.textContent === label)
    ?.control as HTMLInputElement | null | undefined
  if (!input) return
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, text)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

/**
 * New project with **Create a GitHub repository** selected, made on the sample user's
 * company GitHub Enterprise host: their contoso.ghe.com account and its contoso-apps
 * organization. With `adding`, **Add account** is open on that host instead.
 */
function NewProjectGithubShot({ adding = false }: { adding?: boolean }): JSX.Element {
  useEffect(() => {
    let alive = true
    void (async () => {
      await clickWhen('.create-github-check input[type="checkbox"]')
      await choose('GitHub account', ENTERPRISE_ACCOUNT)
      if (!alive) return
      await choose('Owner', 'contoso-apps')
      if (!alive || !adding) return
      const add = [...document.querySelectorAll<HTMLButtonElement>('.gh-repo-account .link-btn')][0]
      add?.click()
      window.setTimeout(() => {
        typeInto('Sign in to', 'contoso.ghe.com')
      }, 200)
    })()
    return () => {
      alive = false
    }
  }, [adding])
  return (
    <CreateProjectScreen
      onCancel={noop}
      initialName="Sales Tracker"
      projectsFolder={String.raw`C:\Users\avery\RayfinProjects`}
    />
  )
}

/** New project with Protos chosen. With `about`, what tells the templates apart is open. */
function NewProjectTemplateShot({ about = false }: { about?: boolean }): JSX.Element {
  return (
    <Steps clicks={['.create-template-choices label:last-child', ...(about ? ['.create-template-info'] : [])]}>
      <CreateProjectScreen
        onCancel={noop}
        initialName="Contoso Expenses"
        projectsFolder={String.raw`C:\Users\avery\RayfinProjects`}
      />
    </Steps>
  )
}

/** Kaizen on the sample app, after a weekly run: its numbers, and what Copilot suggests. */
function KaizenShot({ setup = false }: { setup?: boolean }): JSX.Element {
  const ago = (hours: number): string => new Date(Date.now() - hours * 3_600_000).toISOString()
  const app = (id: string, unit: KaizenMetric['unit'], now: number, before: number): KaizenMetric => ({
    id,
    group: 'app',
    unit,
    now,
    before
  })
  const crash: KaizenMetric = {
    id: 'error:1',
    group: 'error',
    label: 'RangeError: Invalid time value',
    unit: 'count',
    now: 37,
    before: 0,
    sessions: 12
  }
  const slow = app('queries.avgMs', 'ms', 1240, 610)
  const dashboard: KaizenMetric = {
    id: 'page:1',
    group: 'page',
    label: 'Dashboard',
    unit: 'count',
    now: 412,
    before: 388,
    sessions: 96
  }
  const exported: KaizenMetric = {
    id: 'event:1',
    group: 'event',
    label: 'expenses.copied',
    unit: 'count',
    now: 58,
    before: 41,
    sessions: 22
  }
  const monday = new Date()
  monday.setDate(monday.getDate() + ((8 - monday.getDay()) % 7 || 7))
  monday.setHours(9, 0, 0, 0)
  const suggestions: KaizenSuggestion[] = [
    {
      id: 'a',
      kind: 'fix',
      title: 'Handle expenses without a date',
      why: 'The expenses page stops working for people whose list has an expense without a date. It started after the last publish.',
      change:
        'On the expenses page, show “No date” for an expense without one instead of formatting it. Make the date required in the new expense form.',
      impact: 'high',
      effort: 'small',
      evidence: [
        { type: 'metric', metric: crash },
        {
          type: 'answer',
          answer: {
            id: 'query:1',
            label: 'Which page does it happen on?',
            kql: "exceptions | where outerMessage has 'Invalid time value' | summarize errors = count() by operation_Name",
            columns: ['page', 'errors'],
            rows: [['Expenses', '37']],
            total: 1
          }
        }
      ],
      places: [
        {
          file: 'src/pages/Expenses.tsx',
          line: 48,
          first: 46,
          excerpt:
            "        <td>{expense.category}</td>\n        <td>{money.format(expense.amount)}</td>\n        <td>{format(new Date(expense.date), 'd MMM')}</td>\n      </tr>"
        }
      ],
      status: 'open',
      at: ago(2)
    },
    {
      id: 'b',
      kind: 'improve',
      title: 'Load only this month’s expenses on the dashboard',
      why: 'The dashboard is the page people open most, and its data takes twice as long as a week ago, because it loads every expense to add up one month.',
      change: 'Filter the dashboard’s query by the current month.',
      impact: 'medium',
      effort: 'small',
      evidence: [
        { type: 'metric', metric: slow },
        { type: 'metric', metric: dashboard }
      ],
      places: [
        { file: 'src/pages/Dashboard.tsx', line: 12, first: 11, excerpt: 'const all = await client.data.Expense' }
      ],
      status: 'open',
      at: ago(2)
    },
    {
      id: 'c',
      kind: 'feature',
      title: 'Export expenses to a file',
      why: 'People often copy the whole table, mostly at the end of the month.',
      change: 'Add an Export button to the expenses page that saves the filtered list as a CSV file.',
      impact: 'medium',
      effort: 'medium',
      evidence: [{ type: 'metric', metric: exported }],
      status: 'open',
      at: ago(2)
    }
  ]
  const state: KaizenState = {
    setup: { rayfin: '2.1.0', rayfinOk: true, telemetryOn: !setup, tracksPages: !setup, published: !setup },
    spec: {
      path: '.github/workflows/kaizen.md',
      schedule: setup ? { every: 'off' } : { every: 'week', on: 'monday', at: '09:00' },
      maxSuggestions: 5,
      instructions: [
        'Look at how people use this app and where it fails, then suggest what to do next.',
        '',
        'Look for:',
        '',
        '- errors people run into, the most frequent first',
        '- pages, queries and functions that are slow',
        '- what people use most, and what nobody uses'
      ].join('\n')
    },
    runs: setup
      ? []
      : [
          {
            id: 'r1',
            at: ago(2),
            trigger: 'schedule',
            outcome: 'reviewed',
            durationMs: 141_000,
            summary: 'People use the app more than last week, but the expenses page fails for some of them.',
            added: 3,
            changes: [{ direction: 'new', metric: crash }]
          },
          { id: 'r2', at: ago(170), trigger: 'schedule', outcome: 'quiet', durationMs: 9_000, added: 0 }
        ],
    suggestions: setup ? [] : suggestions,
    signals: setup
      ? undefined
      : {
          at: ago(2),
          days: 7,
          metrics: [
            app('signIns.calls', 'count', 148, 131),
            app('appLoads.calls', 'count', 503, 460),
            app('queries.calls', 'count', 6120, 5480),
            app('queries.errorRate', 'percent', 0.4, 0.5),
            slow,
            crash,
            dashboard,
            exported
          ],
          empty: [],
          unread: []
        },
    running: false,
    nextRun: setup ? undefined : monday.toISOString(),
    unseen: 0,
    unseenProblem: false
  }
  return (
    <KaizenView
      project={project}
      kaizen={{
        state,
        error: null,
        running: false,
        live: null,
        run: noop,
        stop: noop,
        mark: async () => true,
        save: async () => true
      }}
      chatBusy={false}
      onBuild={noop}
      onTurnOnTelemetry={noop}
      onUpdateRayfin={noop}
      onPublish={noop}
      onSignIn={noop}
      onOpenFile={noop}
    />
  )
}

function Shot({ id }: { id: string | null }): JSX.Element {
  switch (id) {
    case 'kaizen':
      return <KaizenShot />
    case 'kaizen-setup':
      return <KaizenShot setup />
    case 'touch-up':
      return <TouchUpShot />
    case 'touch-up-draw':
      return <TouchUpDrawShot />
    case 'local-data':
      return <Blueprint view="local-data" />
    case 'preview-local':
      return <LocalPreview />
    case 'seed-offer':
      return <LocalPreview output={false} />
    case 'team-overview': {
      const map = sampleMap()
      // Started a minute and a half ago, so the run's timer reads like a live deploy.
      map.runs = [{ ...sampleRun(), startedAt: new Date(Date.now() - 95_000).toISOString() }]
      return <TeamMapView workspace={sampleWorkspace} initialMap={map} onClose={noop} onOpened={noop} />
    }
    case 'team-publish':
      return (
        <div className="appbar" style={{ display: 'flex', justifyContent: 'flex-end', padding: '8px 16px' }}>
          <Open selector=".team-split-status">
            <TeamPublishControl
              project={project}
              workspaceName={sampleWorkspace.name}
              status={teamStatus}
              syncing={false}
              onPublish={noop}
              onUpdate={noop}
              onCombine={noop}
              onDiscard={noop}
              onViewLogs={noop}
              onRefresh={noop}
            />
          </Open>
        </div>
      )
    case 'team-create':
      // Its checks pass and its pickers load from the sample `team` API, then the name is typed in.
      return (
        <TypeInto placeholder="Sales team apps" text="Finance Team">
          <CreateTeamWorkspaceModal onClose={noop} onChanged={noop} />
        </TypeInto>
      )
    case 'rayfin-version':
      return (
        <footer className="statusbar" style={{ position: 'fixed', left: 0, right: 0, bottom: 0 }}>
          <Open selector=".ver-btn">
            <RayfinVersionControl info={rayfinUpdate} onUpdate={noop} />
          </Open>
        </footer>
      )
    case 'port-conflict':
      return (
        <PortConflictModal
          conflict={{
            port: 5173,
            // A preview of another app, left running by rayfin-local.
            occupant: {
              pid: 18244,
              name: 'node.exe',
              commandLine: `"C:\\Program Files\\nodejs\\node.exe" ${LOCAL_PROJECT_DIR}\\.rayfin-local\\cache\\js\\vite-dev-3f2a91c07d1e\\vite-dev.mjs --root ${LOCAL_PROJECT_DIR}\\packages\\frontend --port 5173`
            },
            canStop: true,
            suggestedPort: 5174,
            needsPush: true
          }}
          projects={[{ name: 'Contoso Expenses', path: LOCAL_PROJECT_DIR }]}
          context="turn"
          busy={null}
          error={null}
          log={[]}
          onUsePort={noop}
          onStop={noop}
          onSkip={noop}
        />
      )
    case 'plan':
      return (
        <main
          className="chat"
          style={{
            minHeight: '100vh',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 32,
            background:
              'radial-gradient(circle at top, color-mix(in srgb, var(--accent) 16%, transparent), transparent 34%), var(--bg)'
          }}
        >
          <div style={{ width: 740, maxWidth: '100%' }}>
            <div className="turn turn--assistant">
              <div className="turn-main">
                <PlanCard
                  plan={plan}
                  projectName="Contoso Expenses"
                  onContentChange={noop}
                  onResolve={noop}
                  onAnswerQuestion={noop}
                  onResume={noop}
                  onExport={noopAsync}
                />
              </div>
            </div>
          </div>
        </main>
      )
    case 'skills':
      return (
        <SelectSkill title="Secure by default">
          <SkillsView project={{ ...project, id: 'p2', name: 'Contoso Expenses', team: undefined }} onChanged={noop} />
        </SelectSkill>
      )
    case 'secrets':
      return (
        <SelectSecret name="OPENAI_API_KEY">
          <SecretsView
            project={{ ...project, id: 'p2', name: 'Contoso Expenses', team: undefined }}
            onChanged={noop}
            onSendToChat={noop}
          />
        </SelectSecret>
      )
    case 'setup':
      return (
        <SetupScreen
          doctor={setupDoctor}
          auth={setupAuth}
          refreshing={false}
          onRefresh={noopAsync}
          onEnter={noop}
        />
      )
    case 'help':
      return <HelpView onClose={noop} onAction={noop} onReportIssue={noop} appVersion="1.11.0" />
    case 'search':
      return <SearchShot />
    case 'deploy-progress':
      return <Deploying />
    case 'deploy-error':
      return <DeployFailed />
    case 'deployments':
      return <Deployments />
    case 'pipeline-editor':
      return (
        <Unfocused>
          <Pipeline view="editor" />
        </Unfocused>
      )
    case 'pipeline-run':
      return (
        <Unfocused>
          <Pipeline view="run" />
        </Unfocused>
      )
    case 'account-menu':
      return <AccountMenuShot />
    case 'blueprint':
      return <Blueprint />
    case 'blueprint-pipeline':
      return <Blueprint />
    case 'supporting-items':
      return <Blueprint view="supporting" />
    case 'supporting-review':
      return (
        <main
          className="chat"
          style={{
            minHeight: '100vh',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 32
          }}
        >
          <div style={{ width: 720, maxWidth: '100%' }}>
            <div className="turn turn--assistant">
              <div className="turn-main">
                <SupportingReviewCard
                  review={sampleSupportingReview}
                  busy={false}
                  onResolve={noop}
                  onViewModel={noop}
                />
              </div>
            </div>
          </div>
        </main>
      )
    case 'model-relations':
    case 'model-access':
      return <Blueprint view="data" />
    case 'model-picker':
      return (
        <Steps clicks={['.mp-pill', '[data-sub="model"]']}>
          <ComposerPicker value={{ model: 'claude-opus-5.5', effort: 'high', autoTier: '', contextTier: '' }} />
        </Steps>
      )
    case 'accounts':
      return <AccountsShot />
    case 'new-project-template':
      return <NewProjectTemplateShot />
    case 'new-project-template-about':
      return <NewProjectTemplateShot about />
    case 'new-project-github':
      return <NewProjectGithubShot />
    case 'new-project-github-add':
      return <NewProjectGithubShot adding />
    case 'model-providers':
      return <AccountsShot providers />
    case 'add-menu':
      return (
        <Steps clicks={['.add-menu .composer-icon-btn', '[data-sub="data"]']}>
          <ComposerPicker value={{ model: 'claude-opus-5.5', effort: 'high', autoTier: '', contextTier: '' }} />
        </Steps>
      )
    case 'plugins':
      // Fabric IQ is on in the sample app's chat, and the Work IQ experiment offers Work IQ.
      return (
        <Steps clicks={['.plugins-menu button']}>
          <ComposerPicker
            value={{ model: '', effort: '', autoTier: '', contextTier: '' }}
            plugins={['fabric-iq']}
            workIq
          />
        </Steps>
      )
    case 'connect-data':
      return <ConnectDataShot />
    case 'ai-models':
      return <AiModelsShot />
    case 'ai-model-access':
      return <AiModelsShot access />
    case 'mcp-plugins':
      // Charts is on in the sample app's chat, beside Fabric IQ.
      return (
        <Steps clicks={['.plugins-menu button']}>
          <ComposerPicker
            value={{ model: '', effort: '', autoTier: '', contextTier: '' }}
            plugins={['fabric-iq', 'mcp:charts']}
            servers={sampleMcpServers}
          />
        </Steps>
      )
    case 'make-tools':
      return (
        <Steps clicks={['.mcp-idea::Make images']}>
          <McpServersModal making onClose={noop} />
        </Steps>
      )
    case 'mcp-servers':
      // A tool made with Copilot and three other servers, each just checked.
      return (
        <Steps
          clicks={[
            '[aria-label="Check Microsoft Learn"]',
            '[aria-label="Check Charts"]',
            '[aria-label="Check Issue tracker"]'
          ]}
        >
          <McpServersModal chat={{ projectId: 'sample', plugins: ['mcp:charts'] }} onClose={noop} />
        </Steps>
      )
    case 'data-chips':
      return (
        <ComposerPicker
          value={{ model: 'claude-opus-5.5', effort: 'high', autoTier: '', contextTier: '' }}
          data={pickedData}
          models={pickedModels}
        />
      )
    case 'settings':
      return <SettingsShot />
    case 'settings-experiments':
      return <SettingsShot experiments />
    case 'training-data':
      // What the sample user recorded, with Copilot's models picked as teachers.
      return (
        <Unfocused>
          <TrainingDataModal onClose={noop} />
        </Unfocused>
      )
    case 'chat-defaults':
      // The sample user's new apps start on Claude Opus 5.5 with Fabric IQ and Charts on.
      return (
        <Unfocused>
          <ChatDefaultsModal
            defaults={{ model: 'claude-opus-5.5', effort: 'high', plugins: ['fabric-iq', 'mcp:charts'] }}
            experiments={{ workIq: true }}
            onChange={noop}
            onClose={noop}
            onManageKeys={noop}
            onManageMcpServers={noop}
          />
        </Unfocused>
      )
    case 'custom-instructions':
      // The sample user's rules for every app they build.
      return (
        <Unfocused>
          <CustomInstructionsModal
            instructions={[
              'Use the system’s light or dark theme by default.',
              'Use sentence case for headings, labels and buttons.',
              'Show amounts in US dollars and dates like 5 Mar 2026.',
              'Put the main action of each page at the top right.'
            ].join('\n')}
            onSave={noop}
            onClose={noop}
          />
        </Unfocused>
      )
    case 'app-gallery':
      // Every app the sample user can open, with the sample app's details open.
      return (
        <Steps clicks={[`[data-app-id="${EXPENSES_ITEM}"]`]}>
          <AppGalleryView onClose={noop} onOpenProject={noop} onNewProject={noop} />
        </Steps>
      )
    default:
      return <p style={{ padding: 24 }}>Unknown shot: {String(id)}</p>
  }
}

installApi()
const params = new URLSearchParams(location.search)
applyTheme(params.get('theme') === 'light' ? 'light' : 'dark')
ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <OverlayProvider>
    <ToastProvider>
      <div style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
        <Shot id={params.get('shot')} />
      </div>
    </ToastProvider>
  </OverlayProvider>
)
