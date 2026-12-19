import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { FileNode, StudioProject, TeamManifest } from '@shared/ipc'
import { ToastProvider } from '../../toast'
import { makeProject } from '../../../test/harness'
import type { PreviewTrace } from '../../pick/useTouchUp'
import BlueprintTab from './BlueprintTab'
import { compareArchitecture, rememberBeforeTurn, snapshotOf } from './changes'
import { clearFabricInfo } from './fabricInfo'

/**
 * The Blueprint tab draws how an app is put together: its parts, what it
 * connects to, and who each connection signs in as. These tests feed it a
 * project's files through a mocked `window.api` and protect what people rely on:
 * the identities and whose credentials the app uses, the details panel and its
 * Copilot hand-offs, and moving between the Architecture, Data model, Fabric
 * connections and Data explorer views.
 */

const WS = '5d1c2a9e-1b7f-4c3d-9e21-8a64f0c2b7d1'
const WAREHOUSE = '9f3b6d10-2c4e-4a8b-b5f1-7d2e9c0a4b63'
const SPEND = 'c41e8a27-5b6d-4f90-8e13-2a7c9d5b1f04'

const FULL_YML = `name: Contoso Expenses
services:
  auth:
    enabled: true
    fabric:
      enabled: true
  data:
    enabled: true
  staticHosting:
    enabled: true
    assetAccess: protected
  functions:
    enabled: true
    auth:
      type: application
connectors:
  - name: finance-warehouse
    type: fabric-warehouse
    config: { workspaceId: ${WS}, itemId: ${WAREHOUSE} }
    auth: { type: application }
    operations: [{ name: read }]
  - name: spend-model
    type: fabric-semanticmodel
    version: '1'
    config: { workspaceId: ${WS}, itemId: ${SPEND} }
    auth: { type: delegated }
`

const SIMPLE_YML = `name: Team Notes
services:
  auth: { enabled: true, fabric: { enabled: true } }
  data: { enabled: true }
`

const SCHEMA = `import { entity, authenticated, anonymous, uuid, text } from '@microsoft/rayfin-core'
@entity()
@authenticated('*', { policy: (q, claims) => q.where('owner_id', claims.sub) })
export class Expense {
  @uuid() id!: string
  @text() owner_id!: string
}
@entity()
@anonymous('read')
export class Receipt {
  @uuid() id!: string
  @text() expense_id!: string
}
export const schema = [Expense, Receipt]
`

const FUNCTIONS = `udf.func('summarizeReport', async (ctx: RayfinContext<AppSchema, AudienceType.AzureAI>) => 1, [])`

const WAREHOUSE_DIR = 'rayfin/connectors/finance-warehouse'
const WAREHOUSE_METADATA = JSON.stringify({
  discoveredAt: '2026-10-20T09:00:00.000Z',
  schemas: [
    {
      schemaName: 'dbo',
      tables: [
        {
          tableName: 'ledger',
          columns: [
            { columnName: 'entry_id', dataType: 'int', isNullable: false },
            { columnName: 'account_id', dataType: 'int', isNullable: false }
          ],
          primaryKeyColumns: ['entry_id'],
          foreignKeys: [
            {
              constraintName: 'FK_ledger_account',
              columnName: 'account_id',
              referencedTableSchema: 'dbo',
              referencedTableName: 'accounts',
              referencedColumnName: 'account_id'
            }
          ]
        },
        { tableName: 'accounts', columns: [{ columnName: 'account_id', dataType: 'int', isNullable: false }], primaryKeyColumns: ['account_id'] }
      ]
    }
  ]
})
const LEDGER = `import { entity, int } from '@microsoft/rayfin-core'
import { Source } from '@microsoft/rayfin-connectors'
@entity()
export class Ledger extends Source({ schema: 'dbo', table: 'ledger', primaryKey: ['entryId'] }) {
  @int({ column: 'entry_id' }) entryId!: number
  @int({ column: 'account_id' }) accountId!: number
}
`

const TREE: FileNode[] = [
  {
    name: 'rayfin',
    path: 'rayfin',
    type: 'dir',
    children: [
      {
        name: 'connectors',
        path: 'rayfin/connectors',
        type: 'dir',
        children: [
          {
            name: 'finance-warehouse',
            path: WAREHOUSE_DIR,
            type: 'dir',
            children: [
              { name: 'Ledger.ts', path: `${WAREHOUSE_DIR}/Ledger.ts`, type: 'file' },
              { name: 'metadata.json', path: `${WAREHOUSE_DIR}/metadata.json`, type: 'file' }
            ]
          }
        ]
      },
      {
        name: 'functions',
        path: 'rayfin/functions',
        type: 'dir',
        children: [
          {
            name: 'src',
            path: 'rayfin/functions/src',
            type: 'dir',
            children: [{ name: 'function_app.ts', path: 'rayfin/functions/src/function_app.ts', type: 'file' }]
          }
        ]
      }
    ]
  }
]

function installApi(files: Record<string, string>): { openExternal: ReturnType<typeof vi.fn> } {
  const openExternal = vi.fn(async () => {})
  ;(window as unknown as { api: unknown }).api = {
    openExternal,
    projects: {
      files: {
        read: vi.fn(async (_id: string, path: string) =>
          path in files ? { path, size: files[path].length, content: files[path] } : { path, size: 0, error: 'missing' }
        ),
        tree: vi.fn(async () => TREE)
      }
    },
    accounts: {
      fabric: vi.fn(async () => ({
        accounts: [{ id: 'a1', user: 'jordan.lee@contoso.com', active: true, shared: true }],
        sharedTokenStore: false
      }))
    },
    secrets: {
      list: vi.fn(async () => ({
        status: 'ready',
        functionsEnabled: true,
        secrets: [{ name: 'OCR_KEY', description: 'Receipt reader key', declared: true, stored: false }]
      }))
    },
    fabric: {
      listWorkspaces: vi.fn(async () => ({
        ok: true,
        workspaces: [{ id: WS, displayName: 'Finance analytics', capacityKind: 'fabric', eligible: true, sku: 'F64' }]
      })),
      listWorkspaceModels: vi.fn(async () => ({ ok: true, models: [{ id: SPEND, name: 'Spend analysis' }] })),
      semanticModelSchema: vi.fn(async () => ({
        ok: false,
        matched: false,
        error: 'offline',
        tables: [],
        columns: [],
        measures: [],
        relationships: [],
        notes: []
      }))
    }
  }
  return { openExternal }
}

const FULL_FILES = {
  'rayfin/rayfin.yml': FULL_YML,
  'rayfin/data/schema.ts': SCHEMA,
  'rayfin/functions/src/function_app.ts': FUNCTIONS,
  [`${WAREHOUSE_DIR}/metadata.json`]: WAREHOUSE_METADATA,
  [`${WAREHOUSE_DIR}/Ledger.ts`]: LEDGER
}

function renderTab(
  over: {
    project?: StudioProject
    teamManifest?: TeamManifest
    fabricUser?: string
    previewTrace?: PreviewTrace
  } = {}
): {
  onSendToChat: ReturnType<typeof vi.fn>
  onConnectData: ReturnType<typeof vi.fn>
  onOpenFile: ReturnType<typeof vi.fn>
  onOpenSecrets: ReturnType<typeof vi.fn>
} {
  const onSendToChat = vi.fn()
  const onConnectData = vi.fn()
  const onOpenFile = vi.fn()
  const onOpenSecrets = vi.fn()
  render(
    <ToastProvider>
      <BlueprintTab
        project={
          over.project ??
          makeProject('p1', { name: 'Contoso Expenses', workspaceName: 'Contoso Apps' })
        }
        refreshKey={0}
        onOpenFile={onOpenFile}
        onSendToChat={onSendToChat}
        onConnectData={onConnectData}
        onOpenSecrets={onOpenSecrets}
        fabricUser={'fabricUser' in over ? over.fabricUser : 'avery.chen@contoso.com'}
        teamManifest={over.teamManifest}
        previewTrace={over.previewTrace}
      />
    </ToastProvider>
  )
  return { onSendToChat, onConnectData, onOpenFile, onOpenSecrets }
}

const node = (name: string | RegExp): HTMLElement => screen.getByRole('button', { name })
const appIdentity = (): HTMLElement => node(/^App identity:/)

beforeEach(() => {
  clearFabricInfo()
  installApi(FULL_FILES)
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  delete (window as unknown as { api?: unknown }).api
})

describe('BlueprintTab', () => {
  it('inspects the selected path, not another connector to the same item, and stages questions', async () => {
    installApi({
      ...FULL_FILES,
      'rayfin/rayfin.yml': `${FULL_YML}  - name: personal-ledger
    type: fabric-warehouse
    config: { workspaceId: ${WS}, itemId: ${WAREHOUSE} }
    auth: { type: delegated }
`
    })
    const { onSendToChat, onOpenFile } = renderTab()
    const link = await screen.findByRole('button', { name: 'Connectors ← Finance warehouse · App identity' })
    expect(link.querySelectorAll('.bp-flow-arrow path')).toHaveLength(1)
    fireEvent.keyDown(link, { key: 'Enter' })
    const panel = within(screen.getByRole('complementary'))
    expect(panel.getByText('Read only')).toBeTruthy()
    expect(panel.getByText('Your sign-in')).toBeTruthy()
    expect(panel.getByText(/The app identity needs its own access/)).toBeTruthy()
    expect(panel.getByText('finance-warehouse')).toBeTruthy()
    expect(panel.queryByText('personal-ledger')).toBeNull()
    fireEvent.click(panel.getByRole('button', { name: 'Open rayfin.yml' }))
    expect(onOpenFile).toHaveBeenCalledWith('rayfin/rayfin.yml')
    fireEvent.click(panel.getByText('Ask Copilot'))
    fireEvent.click(panel.getByText('Why might this fail after publishing?'))
    expect(onSendToChat).toHaveBeenCalledWith(
      'Why might this fail after publishing?', expect.stringContaining('finance-warehouse'), true
    )
    expect(onSendToChat.mock.calls[0][1]).not.toContain('personal-ledger')
    const both = node('Connectors ↔ Finance warehouse · User’s identity')
    expect(both.querySelectorAll('.bp-flow-arrow path')).toHaveLength(2)
    fireEvent.click(both)
    const other = within(screen.getByRole('complementary'))
    expect(other.getByText('personal-ledger')).toBeTruthy()
    expect(other.getByText('Reads and writes')).toBeTruthy()
    expect(other.queryByText(/The app identity needs/)).toBeNull()
  })

  it('isolates a handler’s calls and secrets and opens its own source line', async () => {
    installApi({
      ...FULL_FILES,
      'rayfin/functions/src/function_app.ts': `${FUNCTIONS}
udf.func('readReceipt', async (ctx) => fetch('https://api.mindee.net/ocr', { body: ctx.Secrets.OCR_KEY }), [])`
    })
    const { onOpenFile } = renderTab()
    await screen.findByText('Show functions')
    fireEvent.click(node('Show functions'))
    fireEvent.click(node('Trace readReceipt'))
    const details = within(screen.getByRole('complementary', { name: 'readReceipt details' }))
    expect(details.getByText('Functions → Mindee')).toBeTruthy()
    expect(details.getByText('OCR_KEY')).toBeTruthy()
    expect(details.queryByText(/Azure AI/)).toBeNull()
    expect(node(/Azure AI Foundry, Function connection/).className).toContain('bp-is-dim')
    fireEvent.click(details.getByRole('button', { name: 'Open the code' }))
    expect(onOpenFile).toHaveBeenCalledWith('rayfin/functions/src/function_app.ts', 2)
  })

  it('compares the live architecture with the actual published and pre-message versions', async () => {
    const published = '1'.repeat(40)
    const turn = '2'.repeat(40)
    const blueprint = vi.fn(async (_id: string, commit: string) => commit === published ? {
      ...FULL_FILES,
      'rayfin/rayfin.yml': FULL_YML.replace('auth: { type: application }', 'auth: { type: delegated }'),
      'rayfin/functions/src/function_app.ts': "udf.func('retired', async () => 1, [])"
    } : FULL_FILES)
    Object.assign(window.api.projects, { git: { head: vi.fn(async () => turn), blueprint } })
    await rememberBeforeTurn('p1')
    renderTab({ project: makeProject('p1', { lastDeploy: { commit: published } }) })
    await screen.findByText('Contoso Expenses')
    expect(blueprint).not.toHaveBeenCalled()
    fireEvent.click(node('Changes'))
    const changes = within(screen.getByRole('complementary', { name: 'Changes' }))
    expect(await changes.findByText('retired()')).toBeTruthy()
    expect(changes.getByText('summarizeReport()')).toBeTruthy()
    expect(changes.getByText(/User’s identity · Read only → App identity · Read only/)).toBeTruthy()
    fireEvent.click(changes.getByRole('button', { name: 'Since last message' }))
    expect(await changes.findByText('No architecture changes found.')).toBeTruthy()
    expect(blueprint.mock.calls).toEqual([['p1', published], ['p1', turn]])
  })

  it('distinguishes unavailable versions from an unchanged architecture', async () => {
    renderTab()
    await screen.findByText('Contoso Expenses')
    fireEvent.click(node('Changes'))
    expect(screen.getByText(/No published version/)).toBeTruthy()
    fireEvent.click(node('Since last message'))
    expect(screen.getByText(/No version was recorded/)).toBeTruthy()
    expect(screen.queryByText('No architecture changes found.')).toBeNull()
  })

  it('reports a removed relationship and a new function even when the package layout changed', async () => {
    const before = await snapshotOf('Notes', {
      'rayfin/rayfin.yaml': SIMPLE_YML,
      'rayfin/data/schema.ts': SCHEMA.replace('@text() expense_id!: string', '@one(() => Expense) expense!: Expense')
    })
    const now = await snapshotOf('Notes', {
      'rayfin/rayfin.yml': `${SIMPLE_YML}  functions: { enabled: true, path: packages/functions, auth: { type: application } }`,
      'rayfin/data/schema.ts': SCHEMA.replace('@text() expense_id!: string', ''),
      'packages/functions/src/server.ts': FUNCTIONS
    })
    const changes = compareArchitecture(before!, now!)
    expect(changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'removed', node: 'svc:database', title: 'Expense ↔ Receipt' }),
      expect.objectContaining({ kind: 'added', title: 'summarizeReport()' }),
      expect.objectContaining({ kind: 'added', title: 'Azure AI Foundry' })
    ]))
  })

  it('does not report deletions when a function source could not be read', async () => {
    const blueprint = vi.fn(async () => FULL_FILES)
    installApi({ 'rayfin/rayfin.yml': FULL_YML, 'rayfin/data/schema.ts': SCHEMA })
    Object.assign(window.api.projects, { git: { blueprint } })
    renderTab({ project: makeProject('p1', { lastDeploy: { commit: '1'.repeat(40) } }) })
    await screen.findByText('Contoso Expenses')
    fireEvent.click(node('Changes'))
    expect(await screen.findByText(/Couldn’t read the full architecture/)).toBeTruthy()
    expect(screen.queryByText(/Removed ·/)).toBeNull()
  })

  it('keeps only Overview and Changes and makes the flow list available from the app card', async () => {
    renderTab()
    const lenses = within(await screen.findByRole('group', { name: 'Architecture lenses' }))
    expect(lenses.getAllByRole('button').map((button) => button.textContent)).toEqual(['Overview', 'Changes'])
    expect(lenses.getByRole('button', { name: 'Overview', pressed: true })).toBeTruthy()
    expect(screen.queryByRole('complementary')).toBeNull()
    expect(window.api.secrets.list).not.toHaveBeenCalled()
    fireEvent.click(node('Contoso Expenses, the Fabric app'))
    const app = within(screen.getByRole('complementary', { name: 'Contoso Expenses details' }))
    expect(app.getByText('Functions → Azure AI Foundry')).toBeTruthy()
    fireEvent.click(app.getByText('Connectors ← Finance warehouse'))
    expect(screen.getByRole('complementary', { name: 'Connectors ← Finance warehouse details' })).toBeTruthy()
    fireEvent.click(node('Changes'))
    expect(screen.getByRole('complementary', { name: 'Changes' })).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('complementary')).toBeNull()
    expect(node('Connectors ← Finance warehouse · App identity').querySelector('.bp-flow-arrow')).toBeTruthy()
  })

  it('opens a Preview pick in Overview without conflating code hints with page activity', async () => {
    localStorage.setItem('rayfin.model.view.p1', 'data')
    installApi({
      ...FULL_FILES,
      'src/App.tsx': `function handleClick() { client.functions.summarizeReport.invoke() }\n` +
        '\n'.repeat(10) + '<button onClick={handleClick}>Summary</button>'
    })
    const { onOpenFile } = renderTab({ previewTrace: {
      projectId: 'p1', selections: [{ label: 'Button · Summary', file: 'src/App.tsx', line: 12 }],
      activity: ['connector:finance-warehouse', 'function:notInThisApp']
    } })
    const panel = within(await screen.findByRole('complementary', { name: 'From Preview' }))
    expect(node('Overview').getAttribute('aria-pressed')).toBe('true')
    const inferred = panel.getByText('Inferred from nearby code').parentElement!
    const observed = panel.getByText('Observed in Preview').parentElement!
    expect(await within(inferred).findByText('summarizeReport')).toBeTruthy()
    expect(within(observed).getByText('Connectors ← Finance warehouse')).toBeTruthy()
    expect(observed.textContent).not.toContain('summarizeReport')
    expect(observed.textContent).not.toContain('notInThisApp')
    fireEvent.click(panel.getByText('Button · Summary'))
    expect(onOpenFile).toHaveBeenCalledWith('src/App.tsx', 12)
    fireEvent.click(panel.getByText('Show all data flows'))
    expect(screen.queryByRole('complementary')).toBeNull()
    expect(node('Connectors ← Finance warehouse · App identity').querySelector('.bp-flow-arrow')).toBeTruthy()
    expect(document.querySelector('.bp-indicator')).toBeNull()
    expect(localStorage.getItem('rayfin.model.view.p1')).toBe('data')
  })

  it('draws the app’s pieces, the identities their connections use, and what they reach', async () => {
    renderTab()
    await screen.findByText('Contoso Expenses')
    for (const part of ['Website', 'Sign-in', 'Database', 'Connectors', 'Functions']) {
      expect(node(new RegExp(`^${part}:`))).toBeTruthy()
    }
    // Each piece that reaches outside shows the identities its connections use.
    expect(node('Connectors, uses user’s identity')).toBeTruthy()
    expect(node('Connectors, uses app identity')).toBeTruthy()
    expect(node('Functions, uses app identity')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Functions, uses user’s identity' })).toBeNull()
    // Whose credentials the app uses: the Fabric account it's deployed with.
    expect(within(appIdentity()).getByText('avery.chen@contoso.com')).toBeTruthy()
    expect(within(node(/^Website:/)).getByText('Pages load after sign-in')).toBeTruthy()
    expect(within(node('Azure AI Foundry, Function connection')).getByText('Called by summarizeReport')).toBeTruthy()
    // Sources are grouped by where they live; names come from Fabric once it answers.
    await screen.findByText('Finance analytics')
    const zones = [...document.querySelectorAll<HTMLElement>('.bp-zone')]
    expect(zones.map((z) => z.querySelector('.bp-zone-title')?.textContent)).toEqual(['Finance analytics', 'Azure'])
    expect(within(zones[0]).getByRole('button', { name: 'Spend analysis, Semantic model' })).toBeTruthy()
    expect(within(zones[0]).getByText('Warehouse · Read only')).toBeTruthy()
  })

  it('names a team app’s deploy service principal as the app identity', async () => {
    const manifest = {
      schema: 1,
      name: 'Sales team',
      tenantId: 't',
      deployIdentity: { clientId: 'c1', displayName: 'Fabricator deploy - Sales team' },
      fabric: { production: { id: 'prod', name: 'Sales team' }, previews: { id: 'prev', name: 'Sales previews' } },
      settings: { requireReview: false },
      templateVersion: 3
    }
    renderTab({
      project: makeProject('p1', { name: 'Contoso Expenses', team: { workspaceId: 'w1', folder: 'expenses', worktree: 'x' } }),
      teamManifest: manifest
    })
    await screen.findByText('Contoso Expenses')
    expect(within(appIdentity()).getByText('Fabricator deploy - Sales team')).toBeTruthy()
    expect(screen.getByText('Fabric app in Sales team')).toBeTruthy()
  })

  it('names the active Fabric account when the sign-in status doesn’t', async () => {
    renderTab({ fabricUser: undefined })
    await screen.findByText('Contoso Expenses')
    await waitFor(() => expect(within(appIdentity()).getByText('jordan.lee@contoso.com')).toBeTruthy())
  })

  it('opens a source’s details, and hands a sign-in change to chat', async () => {
    const { onSendToChat } = renderTab()
    await screen.findByText('Contoso Expenses')
    fireEvent.click(node('Finance warehouse, Warehouse'))
    const panel = screen.getByRole('complementary', { name: 'Finance warehouse details' })
    expect(within(panel).getByText('Application: runs as avery.chen@contoso.com, the same for everyone.')).toBeTruthy()
    expect(within(panel).getByText(WAREHOUSE)).toBeTruthy()
    fireEvent.click(within(panel).getByRole('button', { name: /Use user’s identity/ }))
    expect(onSendToChat).toHaveBeenCalledWith(
      'Use the user’s identity for finance-warehouse',
      expect.stringContaining('`auth.type: delegated`'),
      undefined
    )
    // Escape closes it.
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('complementary')).toBeNull()
  })

  it('explains whose credentials the app uses and what to grant them', async () => {
    renderTab()
    await screen.findByText('Contoso Expenses')
    fireEvent.click(appIdentity())
    const panel = screen.getByRole('complementary', { name: 'App identity details' })
    expect(within(panel).getByText('Your Fabric account, which publishes this app')).toBeTruthy()
    expect(within(panel).getByText('Grant it access to')).toBeTruthy()
    expect(within(panel).getByText('Finance warehouse')).toBeTruthy()
    expect(within(panel).getByText('Azure AI Foundry')).toBeTruthy()
    expect(within(panel).queryByText('Spend model')).toBeNull()
  })

  it('narrows a piece’s port to what that piece reaches with that identity', async () => {
    renderTab()
    await screen.findByText('Contoso Expenses')
    fireEvent.click(node('Connectors, uses app identity'))
    const panel = screen.getByRole('complementary', { name: 'Uses app identity details' })
    expect(within(panel).getByText('Connectors')).toBeTruthy()
    expect(within(panel).getByText('Finance warehouse')).toBeTruthy()
    expect(within(panel).queryByText('Azure AI Foundry')).toBeNull()
  })

  it('shows APIs reached with a key, and offers to move a key out of the code', async () => {
    installApi({
      ...FULL_FILES,
      'rayfin/functions/src/function_app.ts': `export const REDDIT_CLIENT_SECRET = 'k3yValue9a8b7c6d5e4f'
udf.func('posts', async () => fetch('https://oauth.reddit.com/r/all'), [])`
    })
    const { onSendToChat } = renderTab()
    await screen.findByText('Contoso Expenses')
    expect(within(node(/^Functions:/)).getByTitle(/REDDIT_CLIENT_SECRET/)).toBeTruthy()
    expect(node('Reddit, reddit.com')).toBeTruthy()
    fireEvent.click(node('Functions, uses a key'))
    const panel = screen.getByRole('complementary', { name: 'Uses a key details' })
    expect(within(panel).getByRole('alert').textContent).toContain('REDDIT_CLIENT_SECRET')
    fireEvent.click(within(panel).getByRole('button', { name: /Move keys into secrets/ }))
    expect(onSendToChat).toHaveBeenCalledWith(
      'Move REDDIT_CLIENT_SECRET into a secret',
      expect.stringContaining('ctx.Secrets'),
      undefined
    )
  })

  it('shows the app’s secrets, which have values, and opens Code → Secrets', async () => {
    installApi({
      ...FULL_FILES,
      'rayfin/rayfin.yml': `${FULL_YML}secrets:
  - name: OCR_KEY
    description: Receipt reader key
`,
      'rayfin/functions/src/function_app.ts': `udf.func('readReceipt', async (ctx) =>
  fetch('https://api.mindee.net/v1/x', { headers: { Authorization: ctx.Secrets.OCR_KEY } }), [])`
    })
    const { onOpenSecrets } = renderTab()
    await screen.findByText('Contoso Expenses')
    const part = node(/^Secrets:/)
    expect(within(part).getByText('OCR_KEY')).toBeTruthy()
    fireEvent.click(part)
    const panel = screen.getByRole('complementary', { name: 'Secrets details' })
    expect(within(panel).getByText('Read by readReceipt')).toBeTruthy()
    // The published app has no value for it, and a function reads it.
    expect(await within(panel).findByText('No value')).toBeTruthy()
    expect(within(panel).getByText(/no value for/).closest('.bp-issue')!.textContent).toContain('OCR_KEY')
    // The API called alongside it.
    expect(within(panel).getByText('Mindee')).toBeTruthy()
    fireEvent.click(within(panel).getByRole('button', { name: /Manage secrets/ }))
    expect(onOpenSecrets).toHaveBeenCalled()
  })

  it('jumps from a table to the Data model view, focused on it', async () => {
    renderTab()
    await screen.findByText('Contoso Expenses')
    fireEvent.click(node(/^Database:/))
    const panel = screen.getByRole('complementary', { name: 'Database details' })
    expect(within(panel).getByText('1 table is readable without signing in.')).toBeTruthy()
    fireEvent.click(within(panel).getByRole('button', { name: /^Expense/ }))
    await screen.findByText(/Focusing Expense/)
    expect(screen.getByRole('tab', { name: /Data model/ }).getAttribute('aria-selected')).toBe('true')
    expect(localStorage.getItem('rayfin.model.view.p1')).toBe('data')
  })

  it('jumps from a warehouse to its tables in the Fabric connections view', async () => {
    const { onOpenFile } = renderTab()
    await screen.findByText('Contoso Expenses')
    // The Data explorer comes last, after the views of what the app is made of and connects to.
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent?.replace(/\d+$/, ''))).toEqual([
      'Architecture',
      'Data model',
      'Fabric connections',
      'Data explorer'
    ])
    // One tab for every source the app connects to: the semantic model and the warehouse.
    expect(screen.getByRole('tab', { name: /Fabric connections/ }).textContent).toContain('2')
    fireEvent.click(node('Finance warehouse, Warehouse'))
    const panel = screen.getByRole('complementary', { name: 'Finance warehouse details' })
    fireEvent.click(within(panel).getByRole('button', { name: 'View the tables' }))

    // The tables the app uses, read from the project: no Fabric query.
    await screen.findByText('ledger')
    expect(
      screen.getByRole('tab', { name: /Fabric connections/ }).getAttribute('aria-selected')
    ).toBe('true')
    expect(localStorage.getItem('rayfin.model.view.p1')).toBe('fabric')
    expect(screen.getByRole('button', { name: 'Finance warehouse Warehouse' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.queryByText('accounts')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'All tables 2' }))
    expect(await screen.findByText('accounts')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Ledger' }))
    expect(onOpenFile).toHaveBeenCalledWith(`${WAREHOUSE_DIR}/Ledger.ts`)
  })

  it('opens the Fabric connections view for a project that remembered the Semantic model view', async () => {
    localStorage.setItem('rayfin.model.view.p1', 'semantic')
    renderTab()
    await screen.findByText('Couldn’t read the semantic model')
    expect(
      screen.getByRole('tab', { name: /Fabric connections/ }).getAttribute('aria-selected')
    ).toBe('true')
  })

  it('offers to add data or AI when the app reaches nothing outside, and has no Fabric connections view', async () => {
    installApi({ 'rayfin/rayfin.yml': SIMPLE_YML, 'rayfin/data/schema.ts': SCHEMA })
    const { onSendToChat, onConnectData } = renderTab({
      project: makeProject('p2', { name: 'Team Notes' })
    })
    await screen.findByText('No outside data yet')
    expect(screen.queryByText('Signs in as')).toBeNull()
    expect(screen.queryByRole('tab', { name: /Fabric connections/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Add data or AI…' }))
    // The data picker, not a prompt for Copilot.
    expect(onConnectData).toHaveBeenCalledOnce()
    expect(onSendToChat).not.toHaveBeenCalled()
  })

  it('remembers the chosen view for the project', async () => {
    localStorage.setItem('rayfin.model.view.p1', 'data')
    renderTab()
    expect(screen.getByRole('tab', { name: /Data model/ }).getAttribute('aria-selected')).toBe('true')
    await screen.findByText(/2 entities/)
    fireEvent.click(screen.getByRole('tab', { name: /Architecture/ }))
    expect(localStorage.getItem('rayfin.model.view.p1')).toBe('architecture')
    await screen.findByText('Contoso Expenses')
  })

  it('shows the app’s local data in the Data explorer, with its summary in the header', async () => {
    const running = {
      projectId: 'p1',
      state: 'running',
      revision: 1,
      ready: {
        features: {
          data: { enabled: true, entities: ['Expense'] },
          storage: { enabled: false, folders: [] },
          auth: { enabled: true, fabric: true, password: false },
          connectors: []
        }
      },
      warnings: [],
      error: null
    }
    Object.assign((window as unknown as { api: object }).api, {
      local: {
        status: vi.fn(async () => running),
        onState: vi.fn(() => () => {}),
        entities: vi.fn(async () => [{ name: 'Expense', rows: 1 }]),
        users: vi.fn(async () => []),
        storage: vi.fn(async () => []),
        seed: vi.fn(async () => ({
          exists: false,
          entities: [],
          storage: [],
          users: [],
          problems: []
        })),
        rows: vi.fn(async () => ({
          columns: [{ name: 'id', type: 'UUID', key: true }],
          rows: [{ id: 'e1' }],
          total: 1
        }))
      }
    })
    renderTab()
    fireEvent.click(screen.getByRole('tab', { name: 'Data explorer' }))
    expect(await screen.findByRole('button', { name: 'Expense, 1 row' })).toBeTruthy()
    expect(localStorage.getItem('rayfin.model.view.p1')).toBe('local-data')
    expect(document.querySelector('.bp-head-slot')!.textContent).toContain('1 entity · 1 row')
    expect(await screen.findByText('1–1 of 1')).toBeTruthy()
  })

  it('explains an unreadable rayfin.yml instead of drawing nothing', async () => {
    installApi({ 'rayfin/rayfin.yml': 'services: [' })
    const { onOpenFile } = renderTab()
    await screen.findByText('Couldn’t draw the app')
    fireEvent.click(screen.getByRole('button', { name: 'Open rayfin.yml' }))
    expect(onOpenFile).toHaveBeenCalledWith('rayfin/rayfin.yml')
  })
})
