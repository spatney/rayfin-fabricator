// Ask your apps' helper for Fabricator: calls one route of a published Rayfin
// app as the signed-in user, so Ask can read the app's data in Fabric, or puts
// a file the user attached into one of the app's storage folders. It
// exchanges a delegated token from the app's Fabric account (the Rayfin CLI's
// sign-in, `authModule`) for a Rayfin session at the app's own brokered-token
// endpoint, which the app accepts when its rayfin.yml turns on
// `services.auth.fabric.externalEntraExchange`, then makes the one call with
// that session. The user's Entra token goes only to the app's API, on Fabric's
// own hosts, for the item the request names; neither token leaves this process.
//
// argv: @<path> to a UTF-8 JSON file the caller owns and deletes afterwards:
//   {"authModule":"<path>","apiUrl":"https://…/appbackends/<item>/BaaSService/","tenantId"?:"<guid>",
//    "workspaceId":"<guid>","itemId":"<guid>","publishableKey":"<key>",
//    "path":"/graphql"|"/connectors/<name>/graphql"|"/connector-invoke/<name>"|"/functions/<name>/invoke",
//    "body":{…},"timeoutMs"?:60000}
// or, to upload, "op":"upload","file":"<absolute path>" and "upload":{folder, fileName, prefix?,
//   contentType, fields?} (what `POST /api/storage/upload` opens it with) instead of path and body.
//   The upload takes the steps of Rayfin's StorageFolderClient: open it, wait for its signed
//   URL, put the bytes there (OneLake's: no session goes with them), commit, wait for it to end.
//
// Writes exactly one JSON line to stdout: {ok:true, status, contentType, body, truncated}
// or {ok:false, error, needsLogin, needsAz, exchange?, wrongTenant?, status?}. `exchange`
// classifies a refused exchange: notEnabled (400), authFailed (401), forbidden (403),
// notAvailable (404) or failed. An upload's {ok:true} body is the app's answer to the step that
// failed, or {"uploaded":{folder, path, name, size, contentType}}.

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { errorMessage, isMain, makeRayfinTokens, runHelper } from './fabric_auth_helper.mjs'

/** The delegated scope Rayfin's direct Entra exchange accepts. */
export const EXCHANGE_SCOPE = 'https://analysis.windows.net/powerbi/api/Item.Execute.All'
const TOKEN_PATH = '/api/auth/v1/brokered/token'
const ERROR_CODE_HEADER = 'x-ms-rayfin-error-code'
const ROUTE =
  /^\/(?:graphql|connectors\/[A-Za-z0-9_-]{1,128}\/graphql|connector-invoke\/[A-Za-z0-9_-]{1,128}|functions\/[A-Za-z0-9_-]{1,128}\/invoke)$/
const API_HOSTS = [
  /\.pbidedicated\.windows(?:-int)?\.net$/i,
  /\.fabric\.microsoft\.com$/i,
  /\.analysis(?:-df)?\.windows(?:-int)?\.net$/i
]
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const EXCHANGE_TIMEOUT_MS = 30_000
const DEFAULT_TIMEOUT_MS = 60_000
const MAX_TIMEOUT_MS = 300_000
/** The most of an answer passed on; the agent reads far less. */
const MAX_BODY = 512 * 1024
/** Where a published app's storage may send a file: Microsoft's storage, as well as Fabric. */
const STORAGE_HOSTS = [
  /(?:^|\.)fabric\.microsoft\.com$/i,
  /\.core\.windows\.net$/i,
  /\.storage\.azure\.net$/i,
  ...API_HOSTS
]
/** A storage folder's name, as Rayfin's client makes it. */
const FOLDER = /^[a-z0-9](?:[a-z0-9-]{1,61})[a-z0-9]$/
const OPERATION = /^[A-Za-z0-9._-]{1,128}$/
/** The largest file Fabricator uploads. */
const MAX_UPLOAD = 100 * 1024 * 1024
/** The storage client's own waits for an operation. */
const POLL_START_MS = 500
const POLL_MAX_MS = 5_000
const POLL_DEADLINE_MS = 120_000
const TRANSFER_TIMEOUT_MS = 300_000

export function parseRequest(arg, read = (path) => readFileSync(path, 'utf8')) {
  const value = String(arg ?? '')
  if (!value.startsWith('@')) throw new Error('usage: @<requestFile>')
  let request
  try {
    request = JSON.parse(read(value.slice(1)).replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new Error(`The request couldn't be read (${error?.code || errorMessage(error)}).`)
  }
  if (!request || typeof request !== 'object' || Array.isArray(request))
    throw new Error('The request must be a JSON object.')
  return request
}

/**
 * The app's API base, once it's a Fabric workload address for the very item,
 * workspace and tenant the request names: https, on Fabric's hosts, with no
 * credentials, query or fragment. Throws otherwise, before any token is read.
 */
export function apiBase({ apiUrl, tenantId, workspaceId, itemId }) {
  let url
  try {
    url = new URL(String(apiUrl ?? ''))
  } catch {
    throw new Error("The app's API address isn't a URL.")
  }
  const path = url.pathname.toLowerCase()
  const has = (name, id) =>
    GUID.test(String(id ?? '')) &&
    (path.includes(`/${name}/${id.toLowerCase()}/`) ||
      path.endsWith(`/${name}/${id.toLowerCase()}`))
  const trusted =
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    API_HOSTS.some((host) => host.test(url.hostname)) &&
    has('workspaces', workspaceId) &&
    has('appbackends', itemId) &&
    (tenantId == null || tenantId === '' || has('tenants', tenantId))
  if (!trusted)
    throw new Error(
      "The app's API address isn't a Fabric address for this app, so Fabricator won't send your sign-in to it."
    )
  return url.href.replace(/\/+$/, '')
}

/** A token's claims, read locally: which organization it's for. */
export function claimsOf(token) {
  try {
    return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'))
  } catch {
    return null
  }
}

/**
 * The user's id in the app, as Rayfin's client reads it from the app's access
 * token (`session.user.id`): its `sub`, or the last segment of a managed
 * hosting token's `.../users/<id>`. What a field that holds who owns a row takes.
 */
export function userIdOf(token) {
  const claims = claimsOf(token)
  const sub = claims?.sub
  if (typeof sub !== 'string' || !sub) return undefined
  if (claims.idtyp === 'fmi' || sub.includes('/users/'))
    return sub.split('/').filter(Boolean).at(-1)
  return sub
}

/** Mask bearer tokens, JWTs and signed URLs' signatures an app might echo back. */
function redact(text) {
  return String(text)
    .replace(/\bBearer\s+[^\s"',;]+/gi, 'Bearer [redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted]')
    .replace(/([?&](?:amp;)?sig=)[^&\s"'<>\\]+/gi, '$1[redacted]')
}

function exchangeFailure(status, code) {
  const exchange =
    { 400: 'notEnabled', 401: 'authFailed', 403: 'forbidden', 404: 'notAvailable' }[status] ??
    'failed'
  const error = {
    notEnabled:
      "The app doesn't accept Fabricator's sign-in: External Entra exchange isn't enabled in its published version.",
    authFailed: 'The app refused your Fabric sign-in.',
    forbidden: "You don't have permission to run this app in Fabric.",
    notAvailable: "Fabric doesn't offer this sign-in for the app here.",
    failed: `Signing in to the app failed (HTTP ${status}).`
  }[exchange]
  return {
    ok: false,
    needsLogin: false,
    needsAz: false,
    exchange,
    status,
    error: code ? `${error} (${redact(code).slice(0, 80)})` : error
  }
}

/** Read at most MAX_BODY characters of a response. */
async function readCapped(response) {
  const text = await response.text().catch(() => '')
  return { body: redact(text.slice(0, MAX_BODY)), truncated: text.length > MAX_BODY }
}

function defaultDeps() {
  return {
    fetch: (url, init) => globalThis.fetch(url, init),
    rayfinTokens: (authModule) => makeRayfinTokens(authModule),
    readFile: (path) => readFileSync(path),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now()
  }
}

const unreachable = (error) => ({
  ok: false,
  needsLogin: false,
  needsAz: false,
  error: `Fabricator couldn't reach the app (${redact(errorMessage(error))}).`
})

/**
 * Sign in to the app at `base` as the user: `{headers, access}` to make calls
 * with, or `{failed}`, the reply that says why not.
 */
async function signIn(request, base, deps) {
  const key = String(request.publishableKey ?? '')
  if (!key) throw new Error("The app's publishable key isn't recorded. Publish the app again.")
  if (!request.authModule)
    throw new Error(
      "The app's Rayfin CLI isn't installed, so Fabricator can't sign in as its Fabric account."
    )

  const tokens = await deps.rayfinTokens(request.authModule)
  const entra = await tokens([EXCHANGE_SCOPE])
  const tenant = claimsOf(entra)?.tid
  if (
    request.tenantId &&
    tenant &&
    String(tenant).toLowerCase() !== String(request.tenantId).toLowerCase()
  ) {
    return {
      failed: {
        ok: false,
        needsLogin: false,
        needsAz: false,
        wrongTenant: true,
        error: "Your Fabric account is in another organization than the app's."
      }
    }
  }

  const app = { 'X-Publishable-Key': key, 'x-ms-workload-resource-moniker': String(request.itemId) }
  let exchanged
  try {
    exchanged = await deps.fetch(`${base}${TOKEN_PATH}`, {
      method: 'POST',
      headers: { ...app, Authorization: `Bearer ${entra}` },
      redirect: 'error',
      signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS)
    })
  } catch (error) {
    return { failed: { ...unreachable(error), exchange: 'failed' } }
  }
  if (!exchanged.ok) {
    await Promise.resolve(exchanged.body?.cancel?.()).catch(() => {})
    return { failed: exchangeFailure(exchanged.status, exchanged.headers.get(ERROR_CODE_HEADER)) }
  }
  const session = await exchanged.json().catch(() => null)
  const access = session?.accessToken
  if (typeof access !== 'string' || !access || /\s/.test(access)) {
    return {
      failed: {
        ok: false,
        needsLogin: false,
        needsAz: false,
        exchange: 'failed',
        error: 'The app answered the sign-in with something Fabricator can’t use.'
      }
    }
  }
  return { headers: { ...app, Authorization: `Bearer ${access}` }, access }
}

export async function run(request, deps = defaultDeps()) {
  if (request.op === 'upload') return upload(request, deps)
  const base = apiBase(request)
  if (!ROUTE.test(String(request.path ?? '')))
    throw new Error(`Fabricator doesn't call ${String(request.path).slice(0, 80)} on apps.`)
  const timeout = Math.min(
    Math.max(Number(request.timeoutMs) || DEFAULT_TIMEOUT_MS, 1_000),
    MAX_TIMEOUT_MS
  )
  const session = await signIn(request, base, deps)
  if (session.failed) return session.failed

  let response
  try {
    response = await deps.fetch(`${base}${request.path}`, {
      method: 'POST',
      headers: { ...session.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(request.body ?? {}),
      redirect: 'error',
      signal: AbortSignal.timeout(timeout)
    })
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError'
    return timedOut
      ? {
          ok: false,
          needsLogin: false,
          needsAz: false,
          error: `The app didn't answer within ${Math.round(timeout / 1000)} s.`
        }
      : unreachable(error)
  }
  const { body, truncated } = await readCapped(response)
  return {
    ok: true,
    status: response.status,
    contentType: response.headers.get('content-type') || undefined,
    body,
    truncated,
    userId: userIdOf(session.access)
  }
}

/* --------------------------------- upload --------------------------------- */

/**
 * What an upload opens with, and the file's bytes. Throws, before any sign-in,
 * when they aren't something Fabricator uploads.
 */
export function uploadOf(request, read = (path) => readFileSync(path)) {
  const spec = request.upload
  if (!spec || typeof spec !== 'object' || Array.isArray(spec))
    throw new Error('The upload has to say what goes where.')
  if (!FOLDER.test(String(spec.folder ?? '')))
    throw new Error(`${String(spec.folder).slice(0, 80)} isn't a storage folder's name.`)
  const name = String(spec.fileName ?? '')
  if (!name.trim() || /[\\/]/.test(name))
    throw new Error("A file's name can't be empty or have folders in it.")
  if (typeof spec.contentType !== 'string' || !spec.contentType.includes('/'))
    throw new Error('The upload has to say what type of file it is.')
  const file = String(request.file ?? '')
  if (!isAbsolute(file)) throw new Error('The file to upload has to be given by its full path.')
  const bytes = read(file)
  if (bytes.length > MAX_UPLOAD) throw new Error('The file is too big to upload.')
  return { spec: { ...spec, maxBytes: bytes.length }, bytes }
}

/** A signed URL to put a file at, when it's Microsoft storage's: https, with no credentials. */
export function storageUrl(value) {
  let url
  try {
    url = new URL(String(value ?? ''))
  } catch {
    return null
  }
  const ok =
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    STORAGE_HOSTS.some((host) => host.test(url.hostname))
  return ok ? url.href : null
}

/**
 * Wait for storage operation `id` to give `want` ('url': where to put the
 * bytes, 'done': its end): `{status}` when it does, `{response}` when the app
 * answered a poll with an error, `{error: [status, code, message]}` when the
 * operation failed or took too long.
 */
async function poll(api, id, want, deps) {
  const deadline = deps.now() + POLL_DEADLINE_MS
  let wait = POLL_START_MS
  for (;;) {
    const response = await api('GET', `operations/${encodeURIComponent(id)}/status`)
    if (!response.ok) return { response }
    const status = (await response.json().catch(() => null)) ?? {}
    if (status.status === 'Failed' || status.success === false) {
      return {
        error: [
          400,
          String(status.errorCode || 'Failed'),
          String(status.errorMessage || 'The upload failed.')
        ]
      }
    }
    if (want === 'url' && typeof status.signedUrl === 'string' && status.signedUrl)
      return { status }
    if (want === 'done' && status.status === 'Succeeded') return { status }
    if (want === 'url' && status.status === 'Succeeded')
      return {
        error: [502, 'Unexpected', 'The upload ended without an address to put the file at.']
      }
    if (deps.now() + wait > deadline)
      return { error: [504, 'Timeout', "The app's storage didn't finish the upload in time."] }
    await deps.sleep(wait)
    wait = Math.min(wait * 2, POLL_MAX_MS)
  }
}

async function upload(request, deps) {
  const base = apiBase(request)
  const { spec, bytes } = uploadOf(request, deps.readFile)
  const session = await signIn(request, base, deps)
  if (session.failed) return session.failed

  const userId = userIdOf(session.access)
  const headers = { ...session.headers, 'X-Correlation-ID': randomUUID() }
  const api = (method, path, body) =>
    deps.fetch(`${base}/api/storage/${path}`, {
      method,
      headers: body === undefined ? headers : { ...headers, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS)
    })
  const answered = async (response) => ({
    ok: true,
    status: response.status,
    ...(await readCapped(response)),
    userId
  })
  const failed = (status, code, message) => ({
    ok: true,
    status,
    body: JSON.stringify({ error: { code, message } }),
    truncated: false,
    userId
  })

  let id
  try {
    const opened = await api('POST', 'upload', spec)
    if (!opened.ok) return await answered(opened)
    id = (await opened.json().catch(() => null))?.operationId
    if (typeof id !== 'string' || !OPERATION.test(id))
      return failed(502, 'Unexpected', "The app's storage didn't open the upload.")
  } catch (error) {
    return unreachable(error)
  }
  // Best effort, as the storage client does: the service drops a staged upload in time anyway.
  const abort = async () => {
    try {
      const response = await api('DELETE', `uploads/${encodeURIComponent(id)}`)
      await response.body?.cancel?.()
    } catch {
      // Nothing more to do.
    }
  }

  try {
    const ready = await poll(api, id, 'url', deps)
    if (ready.response) return await answered(ready.response)
    if (ready.error) return failed(...ready.error)
    const target = storageUrl(ready.status.signedUrl)
    if (!target) {
      await abort()
      return failed(
        502,
        'Unexpected',
        "The app's storage gave an address outside Microsoft's storage, so Fabricator didn't send the file there."
      )
    }
    let put
    try {
      put = await deps.fetch(target, {
        method: 'PUT',
        headers: { 'x-ms-blob-type': 'BlockBlob', 'Content-Type': spec.contentType },
        body: bytes,
        redirect: 'error',
        signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS)
      })
    } catch (error) {
      await abort()
      return failed(
        502,
        'TransferFailed',
        `Putting the file in storage failed (${redact(errorMessage(error))}).`
      )
    }
    await Promise.resolve(put.body?.cancel?.()).catch(() => {})
    if (!put.ok) {
      await abort()
      // A 403 from storage almost always means the signed URL expired.
      return failed(
        put.status,
        put.status === 403 ? 'UploadSessionExpired' : 'TransferFailed',
        `Putting the file in storage failed (HTTP ${put.status}).`
      )
    }
    const committed = await api('POST', `uploads/${encodeURIComponent(id)}/commit`)
    if (!committed.ok) return await answered(committed)
    await Promise.resolve(committed.body?.cancel?.()).catch(() => {})
    const done = await poll(api, id, 'done', deps)
    if (done.response) return await answered(done.response)
    if (done.error) return failed(...done.error)
  } catch (error) {
    return unreachable(error)
  }
  const path = spec.prefix ? `${spec.prefix}/${spec.fileName}` : spec.fileName
  const uploaded = {
    folder: spec.folder,
    path,
    name: spec.fileName,
    size: bytes.length,
    contentType: spec.contentType
  }
  return { ok: true, status: 200, body: JSON.stringify({ uploaded }), truncated: false, userId }
}

if (isMain(import.meta.url)) {
  runHelper(() => run(parseRequest(process.argv[2])))
}
