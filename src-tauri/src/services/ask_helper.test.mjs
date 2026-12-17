import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EXCHANGE_SCOPE, apiBase, parseRequest, run, storageUrl, uploadOf } from './ask_helper.mjs'

const TENANT = '72f988bf-86f1-41af-91ab-2d7cd011db47'
const WS = 'ba72e9d0-fca2-4a9b-9221-95e35ebeae03'
const ITEM = 'c1cd863a-7b9b-4bb3-91cb-1b65d7d48162'
const API = `https://msit.pbidedicated.windows.net/v1/tenants/${TENANT}/workspaces/${WS}/appbackends/${ITEM}/BaaSService/`

function jwt(claims) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${part({ alg: 'none' })}.${part(claims)}.sig`
}

const ENTRA = jwt({ tid: TENANT, aud: 'https://analysis.windows.net/powerbi/api' })

function request(overrides = {}) {
  return {
    authModule: 'C:/app/node_modules/@microsoft/rayfin-cli/dist/auth/index.js',
    apiUrl: API,
    tenantId: TENANT,
    workspaceId: WS,
    itemId: ITEM,
    publishableKey: 'pk_test',
    path: '/graphql',
    body: { query: '{ orders { items { id } } }' },
    ...overrides
  }
}

function response(status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json', ...headers }),
    body: { cancel: async () => {} },
    text: async () => text,
    json: async () => JSON.parse(text)
  }
}

function deps(replies, { token = ENTRA } = {}) {
  const calls = []
  const scopes = []
  return {
    calls,
    scopes,
    fetch: async (url, init) => {
      calls.push({ url, init })
      const reply = replies.shift()
      if (reply instanceof Error) throw reply
      return reply
    },
    rayfinTokens: async () => async (asked) => {
      scopes.push(asked)
      return token
    }
  }
}

test('exchanges the Fabric token for a session, then makes the one call with the session', async () => {
  const d = deps([
    response(200, { accessToken: 'rayfin-session', tokenType: 'Bearer', expiresIn: 3600 }),
    response(200, { data: { orders: { items: [{ id: 1 }] } } })
  ])
  const result = await run(request(), d)
  assert.deepEqual(d.scopes, [[EXCHANGE_SCOPE]])
  assert.equal(d.calls.length, 2)
  const [exchange, call] = d.calls
  assert.equal(exchange.url, `${API.replace(/\/$/, '')}/api/auth/v1/brokered/token`)
  assert.equal(exchange.init.headers.Authorization, `Bearer ${ENTRA}`)
  assert.equal(exchange.init.headers['X-Publishable-Key'], 'pk_test')
  assert.equal(exchange.init.headers['x-ms-workload-resource-moniker'], ITEM)
  assert.equal(exchange.init.redirect, 'error')
  assert.equal(call.url, `${API.replace(/\/$/, '')}/graphql`)
  assert.equal(call.init.headers.Authorization, 'Bearer rayfin-session')
  assert.deepEqual(JSON.parse(call.init.body), request().body)
  assert.equal(result.ok, true)
  assert.equal(result.status, 200)
  assert.deepEqual(JSON.parse(result.body), { data: { orders: { items: [{ id: 1 }] } } })
  assert.ok(
    !JSON.stringify(result).includes(ENTRA) && !JSON.stringify(result).includes('rayfin-session')
  )
})

test("the reply names the user's id in the app, never the session", async () => {
  for (const [claims, id] of [
    [{ sub: 'user-42' }, 'user-42'],
    [{ sub: 'tenants/t/workspaces/w/users/0b5e', idtyp: 'fmi' }, '0b5e'],
    [{ sub: '/apps/x/users/9f1/' }, '9f1'],
    [{}, undefined]
  ]) {
    const session = jwt(claims)
    const d = deps([
      response(200, { accessToken: session }),
      response(200, { data: { createTask: { id: 't1' } } })
    ])
    const result = await run(
      request({ body: { query: 'mutation { createTask(item: { title: "x" }) { id } }' } }),
      d
    )
    assert.equal(result.userId, id)
    assert.ok(!JSON.stringify(result).includes(session))
  }
})

test('a refused exchange says why, and makes no call', async () => {
  for (const [status, exchange] of [
    [400, 'notEnabled'],
    [401, 'authFailed'],
    [403, 'forbidden'],
    [404, 'notAvailable'],
    [500, 'failed']
  ]) {
    const d = deps([response(status, 'refused', { 'x-ms-rayfin-error-code': 'SOME_CODE' })])
    const result = await run(request(), d)
    assert.equal(result.ok, false)
    assert.equal(result.exchange, exchange)
    assert.equal(result.status, status)
    assert.equal(d.calls.length, 1, `no call after a ${status}`)
  }
})

test('a token from another organization is never sent', async () => {
  const d = deps([], { token: jwt({ tid: '11111111-1111-1111-1111-111111111111' }) })
  const result = await run(request(), d)
  assert.equal(result.ok, false)
  assert.equal(result.wrongTenant, true)
  assert.equal(d.calls.length, 0)
})

test('only Fabric addresses for the requested item, and only the app routes Ask uses', async () => {
  for (const apiUrl of [
    API.replace('msit.pbidedicated.windows.net', 'evil.example.com'),
    API.replace('https://', 'http://'),
    API.replace('https://', 'https://user:pw@'),
    `${API}?x=1`,
    API.replace(ITEM, '11111111-1111-1111-1111-111111111111')
  ]) {
    const d = deps([])
    await assert.rejects(run(request({ apiUrl }), d), /isn't a Fabric address/)
    assert.equal(d.calls.length + d.scopes.length, 0, apiUrl)
  }
  for (const path of [
    '/api/auth/v1/signout',
    '/graphql/../admin',
    '/functions/a b/invoke',
    'graphql'
  ]) {
    const d = deps([])
    await assert.rejects(run(request({ path }), d), /doesn't call/)
    assert.equal(d.scopes.length, 0)
  }
  for (const path of [
    '/graphql',
    '/connectors/warehouse/graphql',
    '/connector-invoke/sales',
    '/functions/getReport/invoke'
  ]) {
    assert.ok(apiBase(request({ path })))
  }
})

test('tokens an app echoes back are masked, and long answers are cut', async () => {
  const echoed = `{"note":"Bearer abc.def","jwt":"${ENTRA}","pad":"${'x'.repeat(600 * 1024)}"}`
  const d = deps([
    response(200, { accessToken: 'rayfin-session', tokenType: 'Bearer', expiresIn: 3600 }),
    response(200, echoed)
  ])
  const result = await run(request(), d)
  assert.equal(result.truncated, true)
  assert.ok(result.body.length <= 512 * 1024)
  assert.ok(!result.body.includes('abc.def') && !result.body.includes(ENTRA))
})

test('the request comes from the file the caller names', () => {
  assert.deepEqual(
    parseRequest('@req.json', () => '\uFEFF{"path":"/graphql"}'),
    { path: '/graphql' }
  )
  assert.throws(() => parseRequest('{"path":"/graphql"}'), /usage/)
  assert.throws(() => parseRequest('@req.json', () => '[1]'), /JSON object/)
})

const BYTES = Buffer.from('%PDF-1.7 invoice')
const SAS =
  'https://onelake.blob.fabric.microsoft.com/ws/item/Files/attachment/staging/u1?sv=2024&sig=SECRETSIG'

function uploadRequest(overrides = {}) {
  const { path, body, ...rest } = request()
  return {
    ...rest,
    op: 'upload',
    file: process.platform === 'win32' ? 'C:\\uploads\\invoice.pdf' : '/uploads/invoice.pdf',
    upload: {
      folder: 'attachment',
      fileName: 'invoice.pdf',
      prefix: 'notes/n1',
      contentType: 'application/pdf',
      fields: { note_id: 'n1' }
    },
    ...overrides
  }
}

function uploadDeps(replies, options) {
  const d = deps(replies, options)
  d.waits = []
  d.readFile = () => BYTES
  d.sleep = async (ms) => d.waits.push(ms)
  d.now = () => 0
  return d
}

test('an upload takes the storage client’s steps, as the user, and sends the bytes only to the signed URL', async () => {
  const session = jwt({ sub: 'user-7' })
  const d = uploadDeps([
    response(200, { accessToken: session }),
    response(202, { operationId: 'op-1' }),
    response(200, { operationId: 'op-1', status: 'Running' }),
    response(200, { operationId: 'op-1', status: 'Running', signedUrl: SAS }),
    response(201, ''),
    response(202, { operationId: 'op-1' }),
    response(200, { operationId: 'op-1', status: 'Succeeded', success: true })
  ])
  const result = await run(uploadRequest(), d)
  const base = API.replace(/\/$/, '')
  const [, open, poll1, poll2, put, commit, poll3] = d.calls
  assert.equal(open.url, `${base}/api/storage/upload`)
  assert.equal(open.init.method, 'POST')
  assert.deepEqual(JSON.parse(open.init.body), {
    ...uploadRequest().upload,
    maxBytes: BYTES.length
  })
  assert.equal(open.init.headers.Authorization, `Bearer ${session}`)
  assert.equal(open.init.headers['X-Publishable-Key'], 'pk_test')
  for (const poll of [poll1, poll2, poll3])
    assert.equal(poll.url, `${base}/api/storage/operations/op-1/status`)
  assert.equal(put.url, SAS)
  assert.equal(put.init.method, 'PUT')
  assert.equal(put.init.body, BYTES)
  assert.equal(put.init.headers['x-ms-blob-type'], 'BlockBlob')
  assert.equal(put.init.headers['Content-Type'], 'application/pdf')
  assert.equal(put.init.headers.Authorization, undefined, 'no session goes to storage')
  assert.equal(commit.url, `${base}/api/storage/uploads/op-1/commit`)
  assert.deepEqual(d.waits, [500])
  assert.equal(result.ok, true)
  assert.equal(result.userId, 'user-7')
  assert.deepEqual(JSON.parse(result.body), {
    uploaded: {
      folder: 'attachment',
      path: 'notes/n1/invoice.pdf',
      name: 'invoice.pdf',
      size: BYTES.length,
      contentType: 'application/pdf'
    }
  })
  assert.ok(
    !JSON.stringify(result).includes('SECRETSIG') && !JSON.stringify(result).includes(session)
  )
})

test('an upload the app refuses, or that fails on the way, ends with the app’s answer and cleans up', async () => {
  const refused = uploadDeps([
    response(200, { accessToken: 'rayfin-session' }),
    response(400, { error: { code: 'FolderNotFound', message: 'No folder attachment.' } })
  ])
  const opened = await run(uploadRequest(), refused)
  assert.equal(opened.status, 400)
  assert.match(opened.body, /FolderNotFound/)
  assert.equal(refused.calls.length, 2)

  const failed = uploadDeps([
    response(200, { accessToken: 'rayfin-session' }),
    response(202, { operationId: 'op-2' }),
    response(200, {
      status: 'Failed',
      success: false,
      errorCode: 'Conflict',
      errorMessage: 'invoice.pdf exists.'
    })
  ])
  const conflict = await run(uploadRequest(), failed)
  assert.equal(conflict.status, 400)
  assert.deepEqual(JSON.parse(conflict.body), {
    error: { code: 'Conflict', message: 'invoice.pdf exists.' }
  })

  const expired = uploadDeps([
    response(200, { accessToken: 'rayfin-session' }),
    response(202, { operationId: 'op-3' }),
    response(200, { status: 'Running', signedUrl: SAS }),
    response(403, `<Error><Message>Signature expired ${SAS}</Message></Error>`),
    response(204, '')
  ])
  const put = await run(uploadRequest(), expired)
  assert.equal(put.status, 403)
  assert.match(put.body, /UploadSessionExpired/)
  assert.equal(expired.calls.at(-1).url, `${API.replace(/\/$/, '')}/api/storage/uploads/op-3`)
  assert.equal(expired.calls.at(-1).init.method, 'DELETE')
  assert.ok(!JSON.stringify(put).includes('SECRETSIG'))
})

test('a file goes only to Microsoft storage, and only a file that fits is read', async () => {
  for (const url of [
    'https://evil.example.com/u?sig=x',
    'http://onelake.blob.fabric.microsoft.com/u',
    'https://a:b@onelake.blob.fabric.microsoft.com/u'
  ]) {
    assert.equal(storageUrl(url), null, url)
    const d = uploadDeps([
      response(200, { accessToken: 'rayfin-session' }),
      response(202, { operationId: 'op-4' }),
      response(200, { status: 'Running', signedUrl: url }),
      response(204, '')
    ])
    const result = await run(uploadRequest(), d)
    assert.match(result.body, /outside Microsoft's storage/)
    assert.ok(!d.calls.some((call) => call.init.method === 'PUT'), url)
  }
  for (const url of [
    SAS,
    'https://acct.blob.core.windows.net/c/b?sig=x',
    'https://x.pbidedicated.windows.net/u'
  ])
    assert.ok(storageUrl(url), url)

  for (const upload of [
    { ...uploadRequest().upload, folder: 'Bad Folder' },
    { ...uploadRequest().upload, fileName: 'a/b.pdf' },
    { ...uploadRequest().upload, contentType: undefined }
  ]) {
    const d = uploadDeps([])
    await assert.rejects(run(uploadRequest({ upload }), d))
    assert.equal(d.scopes.length, 0)
  }
  await assert.rejects(run(uploadRequest({ file: 'invoice.pdf' }), uploadDeps([])), /full path/)
  assert.throws(() => uploadOf(uploadRequest(), () => ({ length: 101 * 1024 * 1024 })), /too big/)
})

test('a published app that doesn’t accept the sign-in gets no upload', async () => {
  const d = uploadDeps([response(400, 'refused')])
  const result = await run(uploadRequest(), d)
  assert.equal(result.exchange, 'notEnabled')
  assert.equal(d.calls.length, 1)
})
