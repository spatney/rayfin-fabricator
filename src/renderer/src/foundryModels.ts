import type { ChatModelRef, FoundryDeployment, FoundryResource } from '@shared/ipc'

/** What a deployed model is for: its chip, the AI models tab's filters, and the API a function calls. */
export type ModelUse = 'chat' | 'embeddings' | 'images' | 'audio' | 'other'

export const MODEL_USES: readonly ModelUse[] = ['chat', 'embeddings', 'images', 'audio']

/** What a deployment is for, from the capabilities Foundry lists, else its model's name. */
export function modelUse(deployment: Pick<FoundryDeployment, 'capabilities' | 'model'>): ModelUse {
  const caps = new Set(deployment.capabilities.map((c) => c.toLowerCase()))
  if (caps.has('chatcompletion') || caps.has('responses') || caps.has('completion')) return 'chat'
  if (caps.has('embeddings')) return 'embeddings'
  const model = deployment.model.toLowerCase()
  if (
    caps.has('imagegenerations') ||
    caps.has('imagegeneration') ||
    /dall-e|gpt-image|flux|image/.test(model)
  )
    return 'images'
  if (
    caps.has('realtime') ||
    caps.has('audio') ||
    /whisper|tts|transcribe|audio|realtime/.test(model)
  )
    return 'audio'
  return 'other'
}

/** The uses Try it can send a test prompt for. */
export const canTry = (use: ModelUse): use is 'chat' | 'embeddings' =>
  use === 'chat' || use === 'embeddings'

/** How an app's function calls a model: as the app, with Microsoft Entra ID, or with the resource's key. */
export type ModelAuth = 'entra' | 'key'

/** A model picked in Add data and AI. */
export interface ModelSource {
  resource: FoundryResource
  deployment: FoundryDeployment
  auth: ModelAuth
}

/** A model's key among picks: its resource and deployment, in lower case. */
export function modelKey(resourceId: string, deployment: string): string {
  return `${resourceId.toLowerCase()}/${deployment.toLowerCase()}`
}

export const keyOf = (m: Pick<ModelSource, 'resource' | 'deployment'>): string =>
  modelKey(m.resource.id, m.deployment.name)

/** Microsoft Foundry, or Azure OpenAI for an Azure OpenAI resource. */
export const isAzureOpenAi = (resource: Pick<FoundryResource, 'kind'>): boolean =>
  resource.kind.toLowerCase() === 'openai'

/** What ModelLogo needs to show the model's maker. */
export function logoModel(deployment: Pick<FoundryDeployment, 'model' | 'format'>): {
  id: string
  vendor?: string
} {
  return { id: deployment.model, vendor: deployment.format }
}

/** The API path under `<endpoint>openai/v1/` a function calls for a use. */
function apiPath(use: ModelUse): string | null {
  switch (use) {
    case 'chat':
      return 'chat/completions'
    case 'embeddings':
      return 'embeddings'
    case 'images':
      return 'images/generations'
    default:
      return null
  }
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()

/** "gpt-5.4-mini 2026-03-17, by OpenAI". */
function describeModel(d: FoundryDeployment): string {
  const version = d.version ? ` ${d.version}` : ''
  const maker = d.format ? `, by ${d.format}` : ''
  return `${oneLine(d.model)}${version}${maker}`
}

/** The role a resource's callers need (as Azure names it). */
export function roleFor(resource: Pick<FoundryResource, 'kind'>): string {
  return isAzureOpenAi(resource) ? 'Cognitive Services OpenAI User' : 'Foundry User'
}

/**
 * What Copilot is told about the models a message carries: call each from a
 * Rayfin function, and how. `secrets` names the secret holding each key-auth
 * resource's key, by resource id (lower case).
 */
export function connectModelsContext(
  models: readonly ModelSource[],
  secrets: Readonly<Record<string, string>> = {}
): string {
  if (models.length === 0) return ''
  const one = models.length === 1
  const lines = [
    `[Fabricator: the user added ${one ? 'this Microsoft Foundry model' : 'these Microsoft Foundry models'} to the message. Call ${one ? 'it' : 'each one'} from the app through a Rayfin function, then use ${one ? 'it' : 'them'} for the request above.]`
  ]
  const roles = new Set<string>()
  for (const m of models) {
    const use = modelUse(m.deployment)
    const path = apiPath(use)
    lines.push(
      `- Model deployment "${oneLine(m.deployment.name)}" (${describeModel(m.deployment)}; ${use}) on the Microsoft Foundry resource "${oneLine(m.resource.name)}":`
    )
    lines.push(
      path
        ? `  POST ${m.resource.endpoint}openai/v1/${path} with "model": "${m.deployment.name}"`
        : `  Its API is under ${m.resource.endpoint}openai/v1/, with "model": "${m.deployment.name}"`
    )
    const secret = secrets[m.resource.id.toLowerCase()]
    if (m.auth === 'key' && secret) {
      lines.push(
        `  Auth: send ctx.Secrets.${secret} in an api-key header. Fabricator stored the resource\u2019s key in that secret.`
      )
    } else {
      roles.add(roleFor(m.resource))
      lines.push(
        '  Auth: declare AudienceType.AzureAI on the function\u2019s RayfinContext and send ctx.Tokens.AzureAI as a bearer token.'
      )
    }
  }
  lines.push(
    'Turn on Rayfin Functions first if the app doesn\u2019t have them (npx rayfin functions init, with services.functions.auth.type: application). Write a function for each job the app needs rather than one that passes prompts through from the browser: build the messages in the function, keep the endpoint and deployment name in its code as constants (not process.env), never return a token or key to the browser, and bound what goes in and comes out. Handle 401 and 403 (no access), 429 (rate limited: honor Retry-After) and content filtering (HTTP 400 with code content_filter, or finish_reason "content_filter") with clear messages. Call it from the frontend through the typed functions client (https://rayfin.ai/docs/functions/calling-functions.md); see https://rayfin.ai/docs/functions/connections.md#call-azure-ai-foundry.'
  )
  if (roles.size > 0) {
    lines.push(
      `With Microsoft Entra ID, the app calls as the user\u2019s Azure CLI account while it runs on this computer, and as its own identity once published: each needs the ${[...roles].join(' or ')} role on the resource.`
    )
  }
  return lines.join('\n')
}

/** How a sent message remembers a model (its chip in the transcript). */
export function toModelRef(m: ModelSource): ChatModelRef {
  return {
    deployment: m.deployment.name,
    model: m.deployment.model,
    resource: m.resource.name,
    ...(m.deployment.format ? { format: m.deployment.format } : {}),
    ...(m.auth === 'key' ? { key: true } : {})
  }
}

/* ---------------------------- models waiting to send ---------------------------- */

/** Models picked for each project's next message, kept like its Fabric data. */
const pending = new Map<string, ModelSource[]>()

export function pendingModels(projectId: string): ModelSource[] {
  return pending.get(projectId) ?? []
}

export function setPendingModels(projectId: string, models: readonly ModelSource[]): void {
  if (models.length > 0) pending.set(projectId, [...models])
  else pending.delete(projectId)
}

/* -------------------------------- recent models -------------------------------- */

const RECENT_KEY = 'fabricator.ai.models'
const RECENT_KEPT = 8

interface RecentModel extends ModelSource {
  at: number
}

/** The models last added to a message, newest first. */
export function recentModels(limit = RECENT_KEPT): ModelSource[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]')
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter(
        (m): m is RecentModel =>
          Boolean(m) &&
          typeof m.at === 'number' &&
          typeof m.resource?.id === 'string' &&
          typeof m.resource?.endpoint === 'string' &&
          typeof m.deployment?.name === 'string' &&
          Array.isArray(m.deployment?.capabilities)
      )
      .slice(0, limit)
      .map(({ resource, deployment, auth }) => ({
        resource,
        deployment,
        auth: auth === 'key' ? 'key' : 'entra'
      }))
  } catch {
    return []
  }
}

/** Remember that these models were just added to a message. */
export function rememberModels(models: readonly ModelSource[], now = Date.now()): void {
  const added = new Set(models.map(keyOf))
  const kept = recentModels().filter((m) => !added.has(keyOf(m)))
  const next = [
    ...models.map((m) => ({ ...m, at: now })),
    ...kept.map((m) => ({ ...m, at: 0 }))
  ].slice(0, RECENT_KEPT)
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next))
  } catch {
    // Storage full or unavailable: recents are a convenience.
  }
}

/* ------------------------------ models in the app ------------------------------ */

/** What the app's functions call: Azure AI hosts' first labels, and quoted strings (lower case). */
export interface ModelsInUse {
  hosts: Set<string>
  strings: Set<string>
}

const HOST_RE =
  /\b([a-z0-9][a-z0-9-]{1,62})\.(?:openai|cognitiveservices|services\.ai)\.azure\.com\b/gi
const QUOTED_RE = /['"`]([A-Za-z0-9][A-Za-z0-9._-]{0,63})['"`]/g

export function modelsInUse(sources: readonly { text: string }[]): ModelsInUse {
  const hosts = new Set<string>()
  const strings = new Set<string>()
  for (const { text } of sources) {
    for (const m of text.matchAll(HOST_RE)) hosts.add(m[1].toLowerCase())
    for (const m of text.matchAll(QUOTED_RE)) strings.add(m[1].toLowerCase())
  }
  return { hosts, strings }
}

/** The first label of a resource's endpoint host (`contoso` in `https://contoso.openai.azure.com/`). */
export function hostLabel(endpoint: string): string {
  try {
    return new URL(endpoint).hostname.split('.')[0].toLowerCase()
  } catch {
    return ''
  }
}

/** Whether the app's functions already call this resource, or this deployment on it. */
export function usedByApp(
  inUse: ModelsInUse | null,
  resource: Pick<FoundryResource, 'endpoint'>,
  deployment?: string
): boolean {
  if (!inUse || !inUse.hosts.has(hostLabel(resource.endpoint))) return false
  return deployment === undefined || inUse.strings.has(deployment.toLowerCase())
}
