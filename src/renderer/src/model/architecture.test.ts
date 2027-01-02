import { afterEach, describe, expect, it } from 'vitest'
import { setLanguage } from '../i18n'
import {
  buildArchitecture,
  classifyHost,
  connectorAbility,
  connectorIdentity,
  describeAppIdentity,
  hardcodedSummary,
  parseRayfinConfig,
  routesThrough,
  scanFunctions,
  type AppArchitecture
} from './architecture'
import { parseDataModel } from './parseSchema'

const WS = '11111111-1111-4111-8111-111111111111'
const WAREHOUSE = '22222222-2222-4222-8222-222222222222'
const SPEND = '33333333-3333-4333-8333-333333333333'
const BUDGETS = '44444444-4444-4444-8444-444444444444'

const RAYFIN_YML = `id: contoso-expenses
name: Contoso Expenses
version: 1.0.0
services:
  auth:
    enabled: true
    fabric:
      enabled: true
    allowedRedirectUris:
      - http://localhost:5173
      - https://contoso-expenses.fabricapps.net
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
    enabled: false
connectors:
  - name: finance-warehouse
    type: fabric-warehouse
    config:
      workspaceId: ${WS}
      itemId: ${WAREHOUSE}
    auth:
      type: application
    operations:
      - name: read
  - name: spend-model
    type: fabric-semanticmodel
    version: '1'
    config:
      workspaceId: ${WS}
      itemId: ${SPEND.toUpperCase()}
    auth:
      type: delegated
secrets:
  - name: RECEIPT_OCR_KEY
    description: Key for the receipt reader
`

const FUNCTIONS = `import { AudienceType, UserDataFunctions, type RayfinContext } from '@microsoft/fabric-user-data-functions'
const udf = new UserDataFunctions()

udf.func(
  'summarizeReport',
  async (ctx: RayfinContext<AppSchema, AudienceType.AzureAI>): Promise<string> => ctx.Tokens.AzureAI,
  []
)

udf.func('syncBudgets', async (ctx: RayfinContext<AppSchema, AudienceType.Sql | AudienceType.Fabric>) => 1, [])
// udf.func('retired', async (ctx: RayfinContext<AppSchema, AudienceType.ADO>) => 1, [])
`

const SCHEMA = `import { Expense } from './Expense.js'
import { Report } from './Report.js'
export const schema = [Expense, Report]
`
const EXPENSE = `import { entity, authenticated, uuid, text, one } from '@microsoft/rayfin-core'
@entity()
@authenticated('*', { policy: (q, claims) => q.where('owner_id', claims.sub) })
export class Expense {
  @uuid() id!: string
  @text() owner_id!: string
  @one(() => Report) report!: Report
}
`
const REPORT = `import { entity, anonymous, uuid, text } from '@microsoft/rayfin-core'
@entity()
@anonymous('read')
export class Report {
  @uuid() id!: string
  @text() title!: string
}
`

async function sample(over: Partial<Parameters<typeof buildArchitecture>[0]> = {}): Promise<AppArchitecture> {
  const files: Record<string, string> = {
    'rayfin/data/schema.ts': SCHEMA,
    'rayfin/data/Expense.ts': EXPENSE,
    'rayfin/data/Report.ts': REPORT
  }
  const dataModel = await parseDataModel(async (p) => files[p] ?? null)
  const built = buildArchitecture({
    projectName: 'contoso-expenses',
    rayfinYml: RAYFIN_YML,
    fabric: {
      activeProfile: 'default',
      models: [
        { alias: 'spend', workspaceId: WS, itemId: SPEND },
        { alias: 'budgets', workspaceId: WS, itemId: BUDGETS }
      ]
    },
    dataModel,
    functionSources: [{ path: 'rayfin/functions/src/function_app.ts', text: FUNCTIONS }],
    ...over
  })
  if ('error' in built) throw new Error(built.error)
  return built
}

describe('parseRayfinConfig', () => {
  it('reads services, connectors and secrets', () => {
    const config = parseRayfinConfig(RAYFIN_YML)!
    expect(config.name).toBe('Contoso Expenses')
    expect(config.auth).toMatchObject({ enabled: true, fabric: true, externalEntraExchange: false })
    expect(config.auth.redirectUris).toHaveLength(2)
    expect(config.hosting).toMatchObject({ enabled: true, assetAccess: 'protected', embeddedOnly: false })
    expect(config.functions).toMatchObject({ enabled: true, authType: 'application', path: 'rayfin/functions' })
    expect(config.connectors.map((c) => [c.name, c.type, c.auth, c.operations])).toEqual([
      ['finance-warehouse', 'fabric-warehouse', 'application', ['read']],
      ['spend-model', 'fabric-semanticmodel', 'delegated', []]
    ])
    expect(config.secrets).toEqual([{ name: 'RECEIPT_OCR_KEY', description: 'Key for the receipt reader' }])
  })

  it('reads the older map-shaped connectors block', () => {
    const config = parseRayfinConfig(`services: {}
connectors:
  sales:
    connector: fabric-semanticmodel
    config: { workspaceId: a, itemId: b }
    auth:
      type: delegated
`)!
    expect(config.connectors).toEqual([
      expect.objectContaining({ name: 'sales', type: 'fabric-semanticmodel', workspaceId: 'a', itemId: 'b', auth: 'delegated' })
    ])
  })

  it('returns null for text that is not a YAML mapping', () => {
    expect(parseRayfinConfig('services: [')).toBeNull()
    expect(parseRayfinConfig('- just\n- a list')).toBeNull()
  })
})

describe('scanFunctions', () => {
  it('finds each function and the audiences its handler declares, ignoring comments', () => {
    const scan = scanFunctions([{ path: 'f.ts', text: FUNCTIONS }])
    expect(scan.functions).toMatchObject([
      { name: 'summarizeReport', audiences: ['AzureAI'], file: 'f.ts', line: 4 },
      { name: 'syncBudgets', audiences: ['Sql', 'Fabric'], file: 'f.ts', line: 10 }
    ])
    expect(scan.audiences).toEqual(['AzureAI', 'Sql', 'Fabric'])
  })

  it('keeps shared helpers and a second handler out of a function’s trace', () => {
    const scan = scanFunctions([{ path: 'f.ts', text: `
udf.func('one', async (ctx) => fetch('https://api.mindee.net', { body: ctx.Secrets.OCR }), [])
const helper = (ctx) => ctx.Secrets.SHARED
udf.func('two', async (ctx) => ctx.getDataClient(), [])` }])
    expect(scan.functions).toMatchObject([
      { name: 'one', secrets: ['OCR'], hosts: ['api.mindee.net'], data: false },
      { name: 'two', secrets: [], hosts: [], data: true }
    ])
    expect(scan.secretReads.find((s) => s.name === 'SHARED')?.functions).toEqual([])
  })

  it('finds the web APIs functions call, the secrets they read and keys written into the code', () => {
    const scan = scanFunctions([
      {
        path: 'rayfin/functions/src/keys.ts',
        text: `export const OPENAI_API_KEY = 'k3yValue9a8b7c6d5e4f'
export const TOKEN_URL = 'https://www.reddit.com/api/v1/access_token'
export const KEY_HEADER = 'Ocp-Apim-Subscription-Key'
export const BACKUP_KEY = '<your-key-here-123456>'
`
      },
      {
        path: 'rayfin/functions/src/function_app.ts',
        text: `udf.func('posts', async (ctx) => fetch('https://oauth.reddit.com/r/all', { headers: { k: ctx.Secrets.REDDIT_SECRET } }), [])
udf.func('docs', async () => 'see https://learn.microsoft.com/x', [])
`
      },
      { path: 'rayfin/functions/src/keys.example.ts', text: `export const SAMPLE_API_KEY = 'abc123abc123abc123abc'\nfetch('https://api.example.com')` }
    ])
    expect(scan.calls).toEqual([
      { host: 'www.reddit.com', file: 'rayfin/functions/src/keys.ts', functions: [], key: true },
      { host: 'oauth.reddit.com', file: 'rayfin/functions/src/function_app.ts', functions: ['posts'], key: true },
      { host: 'learn.microsoft.com', file: 'rayfin/functions/src/function_app.ts', functions: ['docs'], key: false }
    ])
    expect(scan.secretsUsed).toEqual(['REDDIT_SECRET'])
    expect(scan.secretReads).toEqual([
      {
        name: 'REDDIT_SECRET',
        functions: ['posts'],
        files: ['rayfin/functions/src/function_app.ts'],
        typed: true,
        legacy: false
      }
    ])
    expect(scan.hardcoded).toEqual([{ file: 'rayfin/functions/src/keys.ts', name: 'OPENAI_API_KEY' }])
  })

  it('tells an address the functions call from one that a sentence mentions', () => {
    const scan = scanFunctions([
      {
        path: 'src/a.ts',
        text: `udf.func('rows', async () => sql(\`
  SELECT * FROM readings -- the codes are at https://dd.eionet.europa.eu/vocabulary
\`), [])
udf.func('load', async () => sql("COPY INTO readings FROM 'https://contoso.blob.core.windows.net/raw/a.csv'"), [])
udf.func('joke', async () => fetch('https://v2.jokeapi.dev/joke').catch(() => 'Try https://status.jokeapi.dev in a while'), [])
`
      }
    ])
    expect(scan.calls.map((call) => call.host)).toEqual(['contoso.blob.core.windows.net', 'v2.jokeapi.dev'])
  })

  it('finds an address however many values or words it has', () => {
    for (const address of [
      '`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&daily=${vars}&timezone=auto`',
      '`https://api.open-meteo.com/orders?$filter=status eq \'Open\' and total gt ${min}`',
      `'https://api.open-meteo.com/search?q=weather in New York today'`
    ]) {
      const scan = scanFunctions([{ path: 'src/a.ts', text: `udf.func('get', async (lat, lon) => fetch(${address}), [])` }])
      expect(scan.calls, address).toMatchObject([{ host: 'api.open-meteo.com', functions: ['get'], key: false }])
    }
  })

  it('finds secrets read with the deprecated ctx.getSecret, and in shared helpers', () => {
    const scan = scanFunctions([
      {
        path: 'src/a.ts',
        text: `const key = (ctx) => ctx.getSecret('LEGACY_KEY')
udf.func('one', async (ctx) => ctx.Secrets.SHARED_KEY, [])
// ctx.Secrets.COMMENTED_OUT
`
      },
      { path: 'src/b.ts', text: `udf.func('two', async (ctx) => ctx.Secrets.SHARED_KEY + ctx.getSecret("SHARED_KEY"), [])` }
    ])
    expect(scan.secretReads).toEqual([
      { name: 'SHARED_KEY', functions: ['one', 'two'], files: ['src/a.ts', 'src/b.ts'], typed: true, legacy: true },
      { name: 'LEGACY_KEY', functions: [], files: ['src/a.ts'], typed: false, legacy: true }
    ])
  })
})

describe('classifyHost', () => {
  it('names well-known services, and which audience reaches them as the app', () => {
    expect(classifyHost('contoso.services.ai.azure.com')).toMatchObject({ label: 'Azure AI Foundry', audience: 'AzureAI' })
    expect(classifyHost('workiq.svc.cloud.microsoft')).toMatchObject({ label: 'Work IQ', audience: 'WorkIQ' })
    expect(classifyHost('api.github.com')).toMatchObject({ label: 'GitHub' })
    expect(classifyHost('api.openai.com')?.audience).toBeUndefined()
  })

  it('groups a site’s hosts and names services on hosting platforms', () => {
    expect(classifyHost('oauth.reddit.com')).toMatchObject({ key: 'web:reddit.com', label: 'Reddit' })
    expect(classifyHost('www.reddit.com')?.key).toBe('web:reddit.com')
    expect(classifyHost('api.contoso.co.uk')).toMatchObject({ key: 'web:contoso.co.uk', label: 'Contoso' })
    expect(classifyHost('mem0.icy-stone.eastus2.azurecontainerapps.io')).toMatchObject({
      label: 'mem0',
      typeLabel: 'Azure Container Apps',
      vendor: 'azure'
    })
  })

  it('names organizations the way they write their name', () => {
    const label = (host: string): string | undefined => classifyHost(host)?.label
    expect(label('www.ncei.noaa.gov')).toBe('NOAA')
    expect(label('api.worldbank.org')).toBe('World Bank')
    expect(label('raw.githubusercontent.com')).toBe('GitHub')
    expect(label('www.bbc.co.uk')).toBe('BBC')
  })

  it('ignores links, docs, sign-in and the app’s own pages', () => {
    // The names standards go by look like addresses too.
    for (const host of ['terminology.hl7.org', 'snomed.info', 'api.contoso.invalid', 'localhost', 'learn.microsoft.com', 'github.com', 'login.microsoftonline.com', 'app.fabric.microsoft.com', 'x.fabricapps.net']) {
      expect(classifyHost(host)).toBeNull()
    }
  })
})

describe('connectors', () => {
  it('runs each connector as its auth.type says, and flags what rayfin up rejects', () => {
    const c = (type: string, auth?: string) => ({ name: 'x', type, operations: [], auth })
    expect(connectorIdentity(c('fabric-warehouse', 'application'))).toEqual({ identity: 'app', issues: [] })
    expect(connectorIdentity(c('fabric-warehouse', 'delegated'))).toEqual({ identity: 'user', issues: [] })

    const semanticApp = connectorIdentity(c('fabric-semanticmodel', 'application'))
    expect(semanticApp.identity).toBe('app')
    expect(semanticApp.issues[0].text).toMatch(/only allow `delegated`/)

    expect(connectorIdentity(c('fabric-sqldatabase')).issues[0].text).toMatch(/no `auth.type`/)
    expect(connectorIdentity(c('fabric-sqldatabase', 'Application')).issues[0].text).toMatch(/lowercase/)
    expect(connectorIdentity(c('kusto', 'obo')).issues[0].text).toMatch(/isn’t valid/)

    expect(connectorIdentity(c('eventhouse', 'application'))).toEqual({ identity: 'app', issues: [] })
    expect(connectorIdentity(c('eventhouse', 'delegated')).issues[0].text).toMatch(/only allow `application`/)
  })

  it('describes what a connector can do', () => {
    const c = (type: string, operations: string[]) => ({ name: 'x', type, operations })
    expect(connectorAbility(c('fabric-warehouse', []))).toBe('Reads and writes')
    expect(connectorAbility(c('fabric-warehouse', ['read']))).toBe('Read only')
    expect(connectorAbility(c('fabric-semanticmodel', []))).toBe('Runs DAX queries')
    expect(connectorAbility(c('kusto', ['executeQuery']))).toBe('Runs KQL queries')
  })
})

describe('buildArchitecture', () => {
  it('lists the app’s services in a stable order with plain summaries', async () => {
    const arch = await sample()
    expect(arch.name).toBe('Contoso Expenses')
    expect(arch.services.map((s) => [s.kind, s.summary])).toEqual([
      ['website', 'Hosted on Fabric'],
      ['signin', 'Microsoft Entra ID, through Fabric'],
      ['database', '2 tables · 1 relationship'],
      ['connectors', '2 connectors to Fabric data'],
      ['functions', '2 server-side functions'],
      ['secrets', '1 secret, stored with the app']
    ])
    const db = arch.services.find((s) => s.kind === 'database')!
    expect(db.meta).toBe('1 row-scoped · 1 public')
    expect(db.tone).toBe('danger')
    expect(arch.database?.tables.map((t) => [t.name, t.tone])).toEqual([
      ['Expense', 'ok'],
      ['Report', 'danger']
    ])
    const fn = arch.services.find((s) => s.kind === 'functions')!
    expect(fn.meta).toBe('Reaches Azure AI Foundry, Fabric SQL & Azure SQL and Fabric REST APIs')
    const secrets = arch.services.find((s) => s.kind === 'secrets')!
    expect(secrets).toMatchObject({ meta: 'RECEIPT_OCR_KEY', issues: [] })
    expect(arch.people).toMatchObject({ access: 'protected', tone: 'ok', signIn: 'Microsoft Entra ID, through Fabric' })
  })

  it('routes each connection through the identity it runs as', async () => {
    const arch = await sample()
    const byTitle = Object.fromEntries(arch.sources.map((s) => [s.title, s]))
    // Delegated first, then the app's.
    expect(arch.sources.map((s) => [s.title, s.identity])).toEqual([
      ['Budgets', 'user'],
      ['Spend', 'user'],
      ['Azure AI Foundry', 'app'],
      ['Fabric REST APIs', 'app'],
      ['Fabric SQL & Azure SQL', 'app'],
      ['Finance warehouse', 'app']
    ])
    // The model declared in fabric.yaml and as a connector is one source (ids match case-insensitively).
    const spend = byTitle.Spend
    expect(spend.kind).toBe('connector')
    expect(spend.typeLabel).toBe('Semantic model')
    expect(spend.connectors.map((c) => c.name)).toEqual(['spend-model'])
    expect(spend.modelAliases).toEqual(['spend'])
    expect(spend.files).toEqual(['fabric.yaml', 'rayfin/rayfin.yml'])
    expect(arch.routes.filter((r) => r.source === spend.id)).toEqual([
      { service: 'svc:website', identity: 'user', source: spend.id },
      { service: 'svc:connectors', identity: 'user', source: spend.id }
    ])
    expect(byTitle['Finance warehouse']).toMatchObject({ ability: 'Read only', identity: 'app' })
    expect(byTitle['Azure AI Foundry'].functions).toEqual(['summarizeReport'])
    expect(byTitle['Fabric SQL & Azure SQL'].functions).toEqual(['syncBudgets'])

    // The Fabric connections view gets each model once, and the SQL connector's tables.
    expect(arch.semanticModels.map((m) => m.alias)).toEqual(['spend', 'budgets'])
    expect(arch.sqlConnectors.map((c) => c.name)).toEqual(['finance-warehouse'])
    expect(byTitle['Finance warehouse'].tablesKey).toBe('sql:finance-warehouse')
    expect(spend.tablesKey).toBeUndefined()
  })

  it('narrows the routes to what a node touches', async () => {
    const arch = await sample()
    expect(routesThrough(arch, null)).toBeNull()
    expect(routesThrough(arch, 'app')).toBeNull()
    expect(routesThrough(arch, 'id:app')!.every((r) => r.identity === 'app')).toBe(true)
    expect(routesThrough(arch, 'svc:functions')!.map((r) => r.source)).toEqual([
      'src:aud:AzureAI',
      'src:aud:Sql',
      'src:aud:Fabric'
    ])
  })

  it('flags configuration rayfin up rejects, and says when pages load before sign-in', async () => {
    const yml = RAYFIN_YML.replace('assetAccess: protected', 'assetAccess: public').replace(
      '  functions:\n    enabled: true\n    auth:\n      type: application',
      '  functions:\n    enabled: true'
    )
    const arch = await sample({ rayfinYml: yml })
    // Public pages are common: a note, not a warning, since the data still needs sign-in.
    expect(arch.people.tone).toBe('ok')
    expect(arch.people.issues.map((i) => i.tone)).toEqual(['info'])
    const website = arch.services.find((s) => s.kind === 'website')!
    expect(website.status).toEqual({ tone: 'off', icon: 'globe', text: 'Pages load before sign-in' })
    expect(website.tone).toBeUndefined()
    const fn = arch.services.find((s) => s.kind === 'functions')!
    expect(fn.tone).toBe('danger')
    expect(fn.issues[0].text).toMatch(/requires/)
  })

  it('reports an unreadable or invalid rayfin.yml', () => {
    const base = { projectName: 'x', fabric: null, dataModel: null, functionSources: [] }
    expect(buildArchitecture({ ...base, rayfinYml: null })).toEqual({ error: expect.stringContaining('couldn’t read') })
    expect(buildArchitecture({ ...base, rayfinYml: 'services: [' })).toEqual({
      error: expect.stringContaining('isn’t valid YAML')
    })
  })

  it('draws a simple app with only its own data and no connections', async () => {
    const arch = await sample({
      rayfinYml: 'name: Notes\nservices:\n  auth: { enabled: true, fabric: { enabled: true } }\n  data: { enabled: true }\n',
      fabric: null,
      functionSources: []
    })
    expect(arch.services.map((s) => s.kind)).toEqual(['signin', 'database'])
    expect(arch.sources).toEqual([])
    expect(arch.routes).toEqual([])
  })

  it('reaches other web APIs with a key, unless an audience reaches them as the app', async () => {
    const arch = await sample({
      functionSources: [
        { path: 'rayfin/functions/src/function_app.ts', text: FUNCTIONS },
        {
          path: 'rayfin/functions/src/web.ts',
          text: `export const OPENAI_API_KEY = 'k3yValue9a8b7c6d5e4f'
udf.func('ask', async (ctx) => fetch('https://contoso.services.ai.azure.com/openai/v1/responses'), [])
udf.func('reddit', async (ctx) => fetch('https://oauth.reddit.com/r/all', { headers: { a: ctx.Secrets.REDDIT_SECRET } }), [])
udf.func('openai', async () => fetch('https://api.openai.com/v1/responses'), [])
`
        }
      ]
    })
    const byTitle = Object.fromEntries(arch.sources.map((s) => [s.title, s]))
    // AzureAI is a declared audience, so its host is reached as the app.
    expect(byTitle['Azure AI Foundry']).toMatchObject({ kind: 'audience', identity: 'app', hosts: ['contoso.services.ai.azure.com'] })
    expect(byTitle.Reddit).toMatchObject({ kind: 'api', identity: 'key', hosts: ['oauth.reddit.com'], functions: ['reddit'] })
    expect(byTitle.OpenAI).toMatchObject({ kind: 'api', identity: 'key', suggestedAudience: undefined })
    expect(arch.sources.map((s) => s.identity).slice(-2)).toEqual(['key', 'key'])
    const title = (id: string): string | undefined => arch.sources.find((s) => s.id === id)?.title
    // The function that calls Reddit reads a secret; the one that calls OpenAI doesn't.
    expect(arch.routes.filter((r) => r.identity === 'key').map((r) => [r.service, title(r.source)])).toEqual([
      ['svc:functions', 'Reddit'],
      ['svc:functions', 'OpenAI'],
      ['svc:secrets', 'Reddit']
    ])
    expect(arch.keys).toEqual({
      used: ['REDDIT_SECRET'],
      declared: [{ name: 'RECEIPT_OCR_KEY', description: 'Key for the receipt reader' }],
      hardcoded: [{ file: 'rayfin/functions/src/web.ts', name: 'OPENAI_API_KEY' }],
      secrets: [
        {
          name: 'RECEIPT_OCR_KEY',
          description: 'Key for the receipt reader',
          declared: true,
          functions: [],
          files: [],
          legacy: false
        },
        {
          name: 'REDDIT_SECRET',
          declared: false,
          functions: ['reddit'],
          files: ['rayfin/functions/src/web.ts'],
          legacy: false
        }
      ]
    })
    const fn = arch.services.find((s) => s.kind === 'functions')!
    expect(fn.tone).toBe('danger')
    expect(fn.issues.map((i) => i.text)).toEqual([hardcodedSummary(arch.keys.hardcoded)])
    const secrets = arch.services.find((s) => s.kind === 'secrets')!
    expect(secrets).toMatchObject({ summary: '2 secrets, stored with the app', tone: 'danger' })
    expect(secrets.issues.map((i) => i.text)).toEqual([
      '`REDDIT_SECRET` is read as `ctx.Secrets` but not declared in rayfin.yml, which is a TypeScript error. Add it in Code → Secrets, which declares it in rayfin.yml.'
    ])
  })

  it('shows secrets as a part of the app, and how they’re read', async () => {
    const arch = await sample({
      rayfinYml: RAYFIN_YML.replace(
        '  functions:\n    enabled: true\n    auth:\n      type: application',
        '  functions:\n    enabled: false'
      ),
      functionSources: [{ path: 'f.ts', text: `udf.func('a', async (ctx) => ctx.getSecret('OLD_TOKEN'), [])` }]
    })
    expect(arch.keys.secrets.map((s) => [s.name, s.declared, s.legacy])).toEqual([
      ['RECEIPT_OCR_KEY', true, false],
      ['OLD_TOKEN', false, true]
    ])
    const secrets = arch.services.find((s) => s.kind === 'secrets')!
    // A name read with ctx.getSecret doesn't need declaring, so nothing is broken.
    expect(secrets.tone).toBeUndefined()
    expect(secrets.issues.map((i) => i.text)).toEqual([
      '`OLD_TOKEN` is read with `ctx.getSecret()`, deprecated in Rayfin 1.36. Read `ctx.Secrets.<NAME>` instead.',
      'Only functions read secrets, and functions are off in rayfin.yml.'
    ])
  })

  it('says an API is reached without a key only when nothing in the code hints at one', async () => {
    const identity = async (...texts: string[]): Promise<string | undefined> => {
      const arch = await sample({
        functionSources: texts.map((text, i) => ({ path: `rayfin/functions/src/f${i}.ts`, text }))
      })
      const found = arch.sources.find((s) => s.title === 'Open-Meteo')!
      expect(arch.routes.find((r) => r.source === found.id)?.identity).toBe(found.identity)
      return found.identity
    }
    const call = `udf.func('getWeather', async () => fetch('https://api.open-meteo.com/v1'), [])`
    expect(await identity(call)).toBe('none')
    // Another function's key, or the app's token for an audience, isn't for this API.
    expect(await identity(call, `udf.func('ocr', async (ctx) => fetch('https://api.mindee.net', { headers: { Authorization: ctx.Secrets.OCR } }), [])`)).toBe('none')
    expect(await identity(call.replace('async () =>', 'async (ctx: RayfinContext<S, AudienceType.Sql>) => ctx.Tokens.Sql &&'))).toBe('none')
    expect(await identity(call.replace(`v1'`, `v1?apikey=' + process.env.METEO`))).toBe('key')
    // What the secrets' generated types say isn't code.
    const generated = { path: 'rayfin/functions/src/secrets.generated.ts', text: 'interface RayfinSecretRegistry { OCR_KEY: string }' }
    const arch = await sample({ functionSources: [{ path: 'rayfin/functions/src/f.ts', text: call }, generated] })
    expect(arch.sources.slice(-1)).toMatchObject([{ title: 'Open-Meteo', identity: 'none' }])
  })

  it('knows an address can hold its key, as a webhook’s does', async () => {
    const arch = await sample({
      functionSources: [{ path: 'f.ts', text: `udf.func('tell', async () => fetch('https://hooks.slack.com/services/T0/B0/x'), [])` }]
    })
    expect(arch.sources.find((s) => s.title === 'Slack')?.identity).toBe('key')
  })

  it('suggests reaching a Microsoft service as the app when it’s called with a key', async () => {
    const arch = await sample({
      functionSources: [{ path: 'f.ts', text: `udf.func('ask', async () => fetch('https://contoso.openai.azure.com/x'), [])` }]
    })
    expect(arch.sources.find((s) => s.title === 'Azure OpenAI')).toMatchObject({
      identity: 'key',
      suggestedAudience: 'AzureAI'
    })
  })
})

describe('buildArchitecture in another language', () => {
  afterEach(async () => {
    await setLanguage('en')
    localStorage.clear()
  })

  it('describes the app in German, keeping the access label prompts quote in English', async () => {
    await setLanguage('de')
    const arch = await sample()
    expect(arch.services.map((s) => s.summary)).toEqual([
      'In Fabric gehostet',
      'Microsoft Entra ID, über Fabric',
      '2 Tabellen · 1 Beziehung',
      '2 Connectors zu Fabric-Daten',
      '2 serverseitige Funktionen',
      '1 Geheimnis, mit der App gespeichert'
    ])
    expect(arch.services.find((s) => s.kind === 'database')!.meta).toBe(
      '1 zeilenbezogen · 1 öffentlich'
    )
    expect(arch.services.find((s) => s.kind === 'functions')!.meta).toBe(
      'Erreicht Azure AI Foundry, Fabric SQL & Azure SQL und Fabric REST APIs'
    )
    expect(arch.database!.tables.find((t) => t.name === 'Report')).toMatchObject({
      label: 'Public',
      accessLabel: 'Öffentlich'
    })
  })
})

describe('describeAppIdentity', () => {
  it('names a team app’s deploy service principal, and a different preview one', () => {
    expect(
      describeAppIdentity({
        team: {
          deployIdentity: { clientId: 'c1', displayName: 'Fabricator deploy - Sales' },
          previewIdentity: { clientId: 'c2', displayName: 'Fabricator previews - Sales' }
        },
        fabricUser: 'me@contoso.com'
      })
    ).toEqual({
      kind: 'service-principal',
      who: 'Fabricator deploy - Sales',
      clientId: 'c1',
      preview: { who: 'Fabricator previews - Sales', clientId: 'c2' }
    })
  })

  it('names the Fabric account a personal app deploys with, when known', () => {
    expect(describeAppIdentity({ fabricUser: 'avery@contoso.com' })).toEqual({ kind: 'account', who: 'avery@contoso.com' })
    expect(describeAppIdentity({})).toEqual({ kind: 'unknown' })
  })
})
