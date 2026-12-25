import type { JSX } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type {
  FileNode,
  GitChange,
  StudioProject,
  SupportingFabricState,
  SupportingItemsView,
  TeamManifest
} from '@shared/ipc'
import { ToastProvider } from '../../toast'
import { makeProject } from '../../../test/harness'
import type { PreviewTrace } from '../../pick/useTouchUp'
import BlueprintTab from './BlueprintTab'
import { compareArchitecture, rememberBeforeTurn, snapshotOf, supportingChanges } from './changes'
import { clearFabricInfo, loadSupportingStates } from './fabricInfo'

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
  /** The app's files changed, as after a chat turn or on another branch. */
  refresh: () => void
} {
  const onSendToChat = vi.fn()
  const onConnectData = vi.fn()
  const onOpenFile = vi.fn()
  const onOpenSecrets = vi.fn()
  const tab = (refreshKey: number): JSX.Element => (
    <ToastProvider>
      <BlueprintTab
        project={
          over.project ??
          makeProject('p1', { name: 'Contoso Expenses', workspaceName: 'Contoso Apps' })
        }
        refreshKey={refreshKey}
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
  const { rerender } = render(tab(0))
  let refreshes = 0
  return { onSendToChat, onConnectData, onOpenFile, onOpenSecrets, refresh: () => rerender(tab(++refreshes)) }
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
    // Under the same name everywhere, and still found by the connector's.
    fireEvent.click(node(/^Connectors:/))
    const connectors = within(screen.getByRole('complementary', { name: 'Connectors details' }))
    fireEvent.click(connectors.getByRole('button', { name: /^Spend analysis/ }))
    expect(screen.getByRole('complementary', { name: 'Spend analysis details' })).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: 'Search the app and its connections' }), { target: { value: 'spend-model' } })
    expect(node('Spend analysis, Semantic model').className).not.toContain('bp-is-dim')
    expect(node('Finance warehouse, Warehouse').className).toContain('bp-is-dim')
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

  describe('with supporting items', () => {
    const LAKE = '7b0d3c55-6a1e-4f02-9d3b-5e8f1a2c4d60'
    /** The spend model reads a lakehouse that a notebook fills from the web; nothing uses the other model yet. */
    const items: SupportingItemsView = {
      available: true,
      on: true,
      workspace: { id: WS, name: 'Finance analytics' },
      items: [
        {
          key: 'm1', folder: 'Spend.SemanticModel', name: 'Spend', type: 'SemanticModel', status: 'applied', itemId: SPEND,
          summary: {
            tables: 3, columns: 9, measures: 4, relationships: 2, storage: 'directLake',
            sources: [{ kind: 'Fabric Lakehouse', function: 'AzureStorage.DataLake', args: [], local: false, item: 'Ledger' }]
          }
        },
        {
          key: 'l1', folder: 'Ledger.Lakehouse', name: 'Ledger', type: 'Lakehouse', status: 'applied', itemId: LAKE,
          written: [{ name: 'fx_rates', notebook: 'Load rates', writtenAt: '2026-12-01T10:00:00Z' }]
        },
        {
          key: 'n1', folder: 'Load rates.Notebook', name: 'Load rates', type: 'Notebook', status: 'applied', itemId: 'n',
          url: 'https://app.fabric.microsoft.com/n',
          notebook: {
            lakehouse: 'Ledger', cells: 3, sqlCells: 1, parameters: ['day'], writesMore: true, deletes: ['old_rates'],
            sources: [{ kind: 'web', detail: 'api.frankfurter.dev' }, { kind: 'secret', detail: 'fx-token (kv-fin)' }]
          }
        },
        { key: 'm2', folder: 'Forecast.SemanticModel', name: 'Forecast', type: 'SemanticModel', status: 'notCreated' }
      ]
    }
    const states: SupportingFabricState[] = [
      { key: 'n1', exists: true, run: 'failed', ranAt: '2026-12-02T10:00:00Z', runUrl: 'https://app.fabric.microsoft.com/run', needsSignIn: false }
    ]
    const site = { 'src/App.tsx': `useSemanticModelQuery({ connection: 'spend-model' })` }

    function installItems(): { fabric: ReturnType<typeof vi.fn>; openExternal: ReturnType<typeof vi.fn> } {
      const { openExternal } = installApi({ ...FULL_FILES, ...site })
      window.api.projects.files.tree = vi.fn(async () => [
        ...TREE,
        { name: 'src', path: 'src', type: 'dir' as const, children: [{ name: 'App.tsx', path: 'src/App.tsx', type: 'file' as const }] }
      ])
      const fabric = vi.fn(async () => states)
      Object.assign(window.api, { supportingItems: { list: vi.fn(async () => items), fabric } })
      return { fabric, openExternal }
    }
    const lit = (name: string | RegExp): boolean => !node(name).className.includes('bp-is-dim')

    it('draws what’s behind a source, back to where its data starts, and lights the whole way to people', async () => {
      installItems()
      renderTab()
      const flow = within(await screen.findByRole('group', { name: 'Finance analytics' }))
      // The model is one card, under the item's own name, beside the warehouse in the same workspace.
      expect(flow.getByRole('button', { name: 'Spend, Semantic model' })).toBeTruthy()
      expect(flow.getByRole('button', { name: 'Finance warehouse, Warehouse' })).toBeTruthy()
      expect(within(flow.getByRole('button', { name: 'Ledger, Lakehouse' })).getByText('Lakehouse · 1 table')).toBeTruthy()
      expect(within(flow.getByRole('button', { name: 'Forecast, Semantic model' })).getByText('Not created yet')).toBeTruthy()
      expect(flow.getByText('Original sources')).toBeTruthy()
      expect(node('Spend ← Ledger · Direct Lake')).toBeTruthy()
      expect(node('Ledger ← Load rates · Writes 1 table')).toBeTruthy()

      // The website's code queries the connector, so its people see this data.
      await waitFor(() => expect(document.querySelectorAll('.bp-edge--wire')).toHaveLength(1))
      fireEvent.click(node('Frankfurter, Website or web API'))
      for (const name of [/^Load rates,/, /^Ledger,/, 'Spend, Semantic model', /^Connectors:/, /^Website:/, 'People who use the app']) {
        const card = node(name).closest('.bp-row, .bp-node')!
        expect(card.className, String(name)).not.toContain('bp-is-dim')
      }
      expect(lit('Forecast, Semantic model')).toBe(false)
      expect(lit('Finance warehouse, Warehouse')).toBe(false)
      const panel = within(screen.getByRole('complementary', { name: 'Frankfurter details' }))
      expect(panel.getAllByRole('button', { name: /^(Load rates|Ledger|Spend)/ }).map((b) => b.querySelector('strong')!.textContent))
        .toEqual(['Load rates', 'Ledger', 'Spend'])

      // The website's code doesn't use the warehouse, so its way stops at the connectors.
      fireEvent.click(node('Finance warehouse, Warehouse'))
      const partLit = (name: RegExp): boolean => !node(name).closest('.bp-row')!.className.includes('bp-is-dim')
      expect([partLit(/^Connectors:/), partLit(/^Website:/), lit('Ledger, Lakehouse')]).toEqual([true, false, false])
      // From the app's side, a connection's way goes on to where its data starts.
      fireEvent.click(node('Connectors ← Spend · User’s identity'))
      expect([lit('Ledger, Lakehouse'), lit('Frankfurter, Website or web API'), lit('Finance warehouse, Warehouse')]).toEqual([true, true, false])
    })

    it('says how a notebook’s latest run went and what it does, and opens its code', async () => {
      const { fabric, openExternal } = installItems()
      const { onOpenFile, onSendToChat } = renderTab()
      const card = await screen.findByRole('button', { name: 'Load rates, Notebook' })
      expect(await within(card).findByText(/^Latest run failed/)).toBeTruthy()
      expect(fabric).toHaveBeenCalledTimes(1)
      fireEvent.click(card)
      const panel = within(screen.getByRole('complementary', { name: 'Load rates details' }))
      expect(panel.getByText('3 cells, 1 in Spark SQL')).toBeTruthy()
      expect(panel.getByText('Key Vault secret fx-token (kv-fin)')).toBeTruthy()
      // Its code names what it writes only as it runs; its latest run said which.
      expect(panel.getByText('fx_rates')).toBeTruthy()
      expect(panel.getByText('old_rates')).toBeTruthy()
      fireEvent.click(panel.getByRole('button', { name: 'Open the code' }))
      expect(onOpenFile).toHaveBeenCalledWith('supporting-items/Load rates.Notebook/notebook-content.py')
      fireEvent.click(panel.getByRole('button', { name: 'Open latest run' }))
      expect(openExternal).toHaveBeenCalledWith('https://app.fabric.microsoft.com/run')

      // A question goes to the chat with the pipeline's structure, for Copilot to check.
      fireEvent.click(panel.getByText('What would break if I removed this?'))
      const prompt = onSendToChat.mock.calls[0][1] as string
      expect(prompt).toContain('Load rates ← Frankfurter · read by the notebook’s code')
      expect(prompt).toContain('Ledger ← Load rates · written by the notebook · fx_rates')
      expect(prompt).toContain('Connectors ← Spend')
      expect(prompt).toContain('supporting-items/Load rates.Notebook')
      expect(prompt).not.toContain('Finance warehouse')

      fireEvent.click(panel.getByRole('button', { name: 'Supporting items' }))
      expect(screen.getByRole('tab', { name: /Supporting items/ }).getAttribute('aria-selected')).toBe('true')
    })

    it('lists a table once when Fabric doesn’t capitalize its name as the code does', async () => {
      installItems()
      const notebook = { ...items.items[2].notebook!, writes: ['FX_Rates'], writesMore: false }
      const named = items.items.map((item) => (item.notebook ? { ...item, notebook } : item))
      Object.assign(window.api.supportingItems, { list: vi.fn(async () => ({ ...items, items: named })) })
      renderTab()
      fireEvent.click(await screen.findByRole('button', { name: 'Load rates, Notebook' }))
      const panel = within(screen.getByRole('complementary', { name: 'Load rates details' }))
      expect(panel.getByText('FX_Rates')).toBeTruthy()
    })

    it('explains a line behind a source, and a model’s place in the pipeline', async () => {
      installItems()
      renderTab()
      fireEvent.click(await screen.findByRole('button', { name: 'Ledger ← Load rates · Writes 1 table' }))
      const line = within(screen.getByRole('complementary', { name: 'Ledger ← Load rates details' }))
      expect(line.getByText('fx_rates')).toBeTruthy()
      fireEvent.click(line.getByRole('button', { name: /^Ledger/ }))
      const lake = within(screen.getByRole('complementary', { name: 'Ledger details' }))
      expect(lake.getByText(/^Written by Load rates/)).toBeTruthy()
      fireEvent.click(lake.getByRole('button', { name: /^Spend/ }))
      const model = within(screen.getByRole('complementary', { name: 'Spend details' }))
      expect(model.getByText('Direct Lake from the Ledger lakehouse')).toBeTruthy()
      // It reads what a notebook writes, not files Fabricator loads.
      expect(model.queryByText(/loads from files/)).toBeNull()
      expect(model.getByText('Where its data comes from')).toBeTruthy()
    })

    it('dates a notebook’s tables and lines by its latest run that worked, and says so only for data that was loaded', async () => {
      const { fabric } = installItems()
      const hourAgo = new Date(Date.now() - 3_700_000).toISOString()
      fabric.mockResolvedValue([
        { key: 'n1', exists: true, run: 'succeeded', ranAt: hourAgo, needsSignIn: false },
        { key: 'm1', exists: true, refresh: 'failed', refreshedAt: hourAgo, needsSignIn: false }
      ])
      renderTab()
      const card = await screen.findByRole('button', { name: 'Load rates, Notebook' })
      expect((await within(card).findByText('Ran 1 hour ago')).parentElement!.title).toMatch(/^Ran 1 hour ago · .*\d{4}/)
      const last = (line: RegExp | string, title: string): string | undefined => {
        fireEvent.click(node(line))
        const term = within(screen.getByRole('complementary', { name: title })).queryByText('Last time')
        return term?.nextElementSibling?.textContent ?? undefined
      }
      // It ran in Fabric since the run Fabricator recorded weeks ago.
      expect(last('Ledger ← Load rates · Writes 1 table', 'Ledger ← Load rates details')).toBe('1 hour ago')
      expect(last(/^Load rates ← Frankfurter/, 'Load rates ← Frankfurter details')).toBe('1 hour ago')
      // Direct Lake reads the tables as they are.
      expect(last('Spend ← Ledger · Direct Lake', 'Spend ← Ledger details')).toBeUndefined()
      fireEvent.click(node('Ledger, Lakehouse'))
      const lake = within(screen.getByRole('complementary', { name: 'Ledger details' }))
      expect(lake.getByText('Written by Load rates 1 hour ago')).toBeTruthy()
    })

    it('tells a lakehouse from its SQL endpoint, and dates an import by a refresh that worked', async () => {
      const { fabric } = installItems()
      const read = window.api.projects.files.read
      const yml = FULL_YML.replace('connectors:\n', `connectors:
  - name: ledger-lake
    type: fabric-sqlanalytics
    config: { workspaceId: ${WS}, itemId: ${LAKE} }
    auth: { type: delegated }
`)
      window.api.projects.files.read = async (id, path) =>
        path === 'rayfin/rayfin.yml' ? { path, size: yml.length, content: yml } : read(id, path)
      const imported = { ...items, items: items.items.map((i) => (i.key === 'm1' ? { ...i, summary: { ...i.summary!, storage: 'import' } } : i)) }
      window.api.supportingItems.list = vi.fn(async () => imported)
      const refreshedAt = new Date(Date.now() - 3_700_000).toISOString()
      const line = 'Spend ← Ledger · Import'
      fabric.mockResolvedValue([{ key: 'm1', exists: true, refresh: 'failed', refreshedAt, needsSignIn: false }])
      renderTab()
      expect(await screen.findByText('Latest refresh failed 1 hour ago')).toBeTruthy()
      fireEvent.click(node(line))
      expect(within(screen.getByRole('complementary')).queryByText('Last time')).toBeNull()

      fireEvent.click(node('Ledger, Lakehouse'))
      const lake = within(screen.getByRole('complementary', { name: 'Ledger details' }))
      fireEvent.click(lake.getByText('Lakehouse SQL endpoint'))
      expect(within(screen.getByRole('complementary', { name: 'Ledger details' })).getByText('How it runs')).toBeTruthy()

      cleanup()
      clearFabricInfo()
      fabric.mockResolvedValue([{ key: 'm1', exists: true, refresh: 'succeeded', refreshedAt, needsSignIn: false }])
      renderTab()
      expect(await screen.findByText('Refreshed 1 hour ago')).toBeTruthy()
      fireEvent.click(node(line))
      expect(within(screen.getByRole('complementary')).getByText('Last time').nextElementSibling!.textContent).toBe('1 hour ago')
    })

    it('takes the pipeline away with the app’s last supporting item, whatever is selected', async () => {
      installItems()
      const { refresh } = renderTab()
      fireEvent.click(await screen.findByRole('button', { name: 'Ledger ← Load rates · Writes 1 table' }))
      expect(screen.getByRole('complementary', { name: 'Ledger ← Load rates details' })).toBeTruthy()
      // Another branch doesn't have them.
      window.api.supportingItems.list = vi.fn(async () => ({ ...items, items: [] }))
      refresh()
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Ledger, Lakehouse' })).toBeNull())
      expect(node('Finance warehouse, Warehouse')).toBeTruthy()
      expect(screen.queryByRole('button', { name: /^Ledger ←/ })).toBeNull()
      expect(screen.queryByRole('complementary')).toBeNull()
    })

    it('says an item that was never created isn’t in Fabric, also when it can’t be applied', async () => {
      installItems()
      const broken = { status: 'unreadable', itemId: undefined, url: undefined, notebook: undefined } as const
      window.api.supportingItems.list = vi.fn(async () => ({
        ...items,
        items: items.items.map((i) => (i.key === 'n1' ? { ...i, ...broken } : i))
      }))
      renderTab()
      const card = await screen.findByRole('button', { name: 'Load rates, Notebook' })
      expect(card.className).toContain('bp-is-planned')
      fireEvent.click(card)
      const panel = within(screen.getByRole('complementary', { name: 'Load rates details' }))
      expect(panel.getByText(/isn’t in Fabric yet/)).toBeTruthy()
      expect(panel.queryByText(/Fabricator created it/)).toBeNull()
    })

    it('finds a supporting item by a table it holds', async () => {
      installItems()
      renderTab()
      await screen.findByRole('button', { name: 'Ledger, Lakehouse' })
      fireEvent.change(screen.getByRole('textbox', { name: 'Search the app and its connections' }), { target: { value: 'fx_rates' } })
      // And the notebook that writes it.
      expect([lit('Ledger, Lakehouse'), lit('Load rates, Notebook')]).toEqual([true, true])
      expect(lit('Forecast, Semantic model')).toBe(false)
    })

    it('lists the supporting items that changed, and marks them on the map', async () => {
      installItems()
      const change = (path: string, status: GitChange['status']): GitChange =>
        ({ path: `supporting-items/${path}`, status, insertions: 1, deletions: 0 })
      const compareChanges = vi.fn(async () => [
        change('Load rates.Notebook/.platform', 'added'),
        change('Load rates.Notebook/notebook-content.py', 'added'),
        change('applied.json', 'modified')
      ])
      const changes = vi.fn(async () => [change('Spend.SemanticModel/definition/model.tmdl', 'modified')])
      Object.assign(window.api.projects, { git: { blueprint: vi.fn(async () => FULL_FILES), compareChanges, changes } })
      const commit = '1'.repeat(40)
      renderTab({ project: makeProject('p1', { lastDeploy: { commit } }) })
      await screen.findByRole('button', { name: 'Load rates, Notebook' })
      fireEvent.click(node('Changes'))
      const panel = within(screen.getByRole('complementary', { name: 'Changes' }))
      expect(await panel.findByText('Added · Notebook')).toBeTruthy()
      expect(panel.getByText('Changed · Semantic model')).toBeTruthy()
      expect(panel.getAllByRole('button', { name: /Added|Changed|Removed/ })).toHaveLength(2)
      expect(compareChanges).toHaveBeenCalledWith('p1', commit, 'HEAD')
      expect(within(node('Load rates, Notebook')).getByTitle('Added')).toBeTruthy()
      expect(lit('Frankfurter, Website or web API')).toBe(false)
      fireEvent.click(panel.getByText('Load rates'))
      expect(screen.getByRole('complementary', { name: 'Load rates details' }).textContent).toContain('Added · Load rates')
    })

    it('nets out what was saved and what isn’t yet', () => {
      const list = (...of: [string, GitChange['status']][]): GitChange[] =>
        of.map(([path, status]) => ({ path: `supporting-items/${path}`, status, insertions: 0, deletions: 0 }))
      const kinds = (...lists: GitChange[][]): string[] =>
        supportingChanges(lists).map((c) => `${c.kind} ${c.title} (${c.detail})`)
      const [added, gone] = [list(['A.Notebook/.platform', 'added']), list(['A.Notebook/.platform', 'deleted'])]
      expect(kinds(added, gone)).toEqual([])
      expect(kinds(gone, added)).toEqual(['changed A (Notebook)'])
      expect(kinds(added, list(['A.Notebook/notebook-content.py', 'modified']))).toEqual(['added A (Notebook)'])
      expect(kinds(gone)).toEqual(['removed A (Notebook)'])
      expect(kinds(list(['README.md', 'modified'], ['applied.json', 'modified']))).toEqual([])

      // Git calls files that look alike renamed, also those of an item another took the place of.
      const renamed = (to: string, lines: number): GitChange[] =>
        ['.platform', 'notebook-content.py'].map((file) => ({
          path: `supporting-items/${to}.Notebook/${file}`, oldPath: `supporting-items/A.Notebook/${file}`,
          status: 'renamed', insertions: lines, deletions: lines
        }))
      expect(kinds(renamed('B', 2))).toEqual(['removed A (Notebook)', 'added B (Notebook)'])
      // Only its name changed, so it's the same item.
      expect(kinds(renamed('B', 1))).toEqual(['changed B (Notebook)'])
      expect(kinds(added, renamed('B', 1))).toEqual(['added B (Notebook)'])
    })

    it('asks Fabric about the items once in a while, and again when one changed or it couldn’t say', async () => {
      const { fabric } = installItems()
      await loadSupportingStates('p1', items.items)
      await loadSupportingStates('p1', items.items)
      expect(fabric).toHaveBeenCalledTimes(1)
      await loadSupportingStates('p1', [{ ...items.items[0], appliedAt: '2026-12-03T10:00:00Z' }])
      expect(fabric).toHaveBeenCalledTimes(2)
      fabric.mockResolvedValue([{ key: 'm1', needsSignIn: true }])
      clearFabricInfo()
      await loadSupportingStates('p1', items.items)
      await loadSupportingStates('p1', items.items)
      expect(fabric).toHaveBeenCalledTimes(4)
      // Nothing is in Fabric yet: nothing to ask.
      expect(await loadSupportingStates('p1', [items.items[3]])).toBeNull()
      expect(fabric).toHaveBeenCalledTimes(4)
    })
  })

  it('says when functions call a public API without a key', async () => {
    installApi({
      ...FULL_FILES,
      'rayfin/functions/src/function_app.ts': `udf.func('getWeather', async () => fetch('https://api.open-meteo.com/v1'), [])`
    })
    renderTab()
    fireEvent.click(await screen.findByRole('button', { name: 'Functions, uses no key' }))
    const panel = within(screen.getByRole('complementary', { name: 'Uses no key details' }))
    fireEvent.click(panel.getByText('Open-Meteo'))
    const source = within(screen.getByRole('complementary', { name: 'Open-Meteo details' }))
    expect(source.getByText(/most likely open to everyone/)).toBeTruthy()
    expect(source.queryByText(/sends its own key/)).toBeNull()
  })

  it('explains an unreadable rayfin.yml instead of drawing nothing', async () => {
    installApi({ 'rayfin/rayfin.yml': 'services: [' })
    const { onOpenFile } = renderTab()
    await screen.findByText('Couldn’t draw the app')
    fireEvent.click(screen.getByRole('button', { name: 'Open rayfin.yml' }))
    expect(onOpenFile).toHaveBeenCalledWith('rayfin/rayfin.yml')
  })
})
