import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type {
  FabricWorkspace,
  FoundryDeployment,
  FoundryResource,
  WorkspaceDataItem
} from '@shared/ipc'
import ConnectDialog from './ConnectDialog'
import { makeProject } from '../../../test/harness'
import { connectedFromWorkspaces, type DataSource } from '../../fabricData'
import { recentModels, type ModelSource } from '../../foundryModels'

const ws = (id: string, displayName: string): FabricWorkspace => ({
  id,
  displayName,
  capacityKind: 'fabric',
  eligible: true
})
const WORKSPACES = [
  ws('ws-app', 'App WS'),
  ws('ws-fin', 'Finance'),
  ws('ws-ops', 'Ops'),
  ws('ws-z', 'Zeta')
]

const DATA: Record<string, WorkspaceDataItem[]> = {
  'ws-app': [
    { id: 'l1', name: 'orders', type: 'Lakehouse' },
    { id: 'm1', name: 'Sales', type: 'SemanticModel' },
    { id: 'a1', name: 'Ask finance', type: 'DataAgent' }
  ],
  'ws-fin': [{ id: 'w1', name: 'Inventory', type: 'Warehouse' }],
  'ws-ops': [],
  'ws-z': []
}

const SUB = '11111111-2222-3333-4444-555555555555'
const resource = (
  name: string,
  yours: boolean,
  over: Partial<FoundryResource> = {}
): FoundryResource => ({
  id: `/subscriptions/${SUB}/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/${name}`,
  name,
  kind: 'AIServices',
  location: 'eastus2',
  subscriptionId: SUB,
  resourceGroup: 'rg',
  endpoint: `https://${name}.openai.azure.com/`,
  keysAllowed: false,
  yours,
  ...over
})
const MINE = resource('contoso-ai', true)
const MINE2 = resource('contoso-labs', true, { location: 'westus3' })
const THEIRS = resource('fabrikam-ai', false, { keysAllowed: true })
const deployment = (
  name: string,
  capabilities = ['chatCompletion', 'responses']
): FoundryDeployment => ({
  name,
  model: name,
  version: '2026-03-17',
  format: 'OpenAI',
  sku: 'GlobalStandard',
  tokensPerMinute: 1_000_000,
  capabilities,
  state: 'Succeeded'
})
const DEPLOYMENTS: Record<string, FoundryDeployment[]> = {
  [MINE.id]: [deployment('gpt-5.4-mini'), deployment('text-embedding-3-small', ['embeddings'])],
  [MINE2.id]: [deployment('model-router', []), deployment('gpt-6-luna')],
  [THEIRS.id]: [deployment('gpt-6-luna')]
}

interface Over {
  listWorkspaces?: ReturnType<typeof vi.fn>
  listWorkspaceData?: ReturnType<typeof vi.fn>
  rayfinYml?: string
  loginRayfin?: ReturnType<typeof vi.fn>
  azureSignedIn?: boolean
  resources?: ReturnType<typeof vi.fn>
  access?: ReturnType<typeof vi.fn>
}

function installApi(over: Over = {}) {
  const listWorkspaceData =
    over.listWorkspaceData ?? vi.fn(async (id: string) => ({ ok: true, items: DATA[id] ?? [] }))
  const loginRayfin = over.loginRayfin ?? vi.fn(async () => ({ ok: true, exitCode: 0 }))
  const loginAz = vi.fn(async () => ({ ok: true, exitCode: 0 }))
  const check = vi.fn(async () => ({ az: { signedIn: over.azureSignedIn ?? true } }))
  const foundry = {
    resources:
      over.resources ??
      vi.fn(async () => ({
        ok: true,
        azInstalled: true,
        needsLogin: false,
        user: 'ana@contoso.com',
        tenant: 'tenant-1',
        resources: [MINE, THEIRS],
        readAt: 1
      })),
    deployments: vi.fn(async (id: string) => ({
      ok: true,
      needsLogin: false,
      deployments: DEPLOYMENTS[id] ?? []
    })),
    access:
      over.access ??
      vi.fn(async () => ({
        ok: true,
        needsLogin: false,
        canCall: true,
        canGrant: false,
        canUseKey: false,
        role: 'Foundry User'
      })),
    grant: vi.fn(async () => ({ ok: true, needsLogin: false, already: false })),
    tryModel: vi.fn(async () => ({
      ok: true,
      text: 'Hello from gpt-5.4-mini.',
      ms: 1200,
      promptTokens: 12,
      completionTokens: 8
    }))
  }
  const openExternal = vi.fn(async () => {})
  ;(window as unknown as { api: unknown }).api = {
    deploy: {
      list: vi.fn(async () => [{ workspaceName: 'App WS', active: true, workspaceId: 'ws-app' }])
    },
    fabric: {
      listWorkspaces:
        over.listWorkspaces ?? vi.fn(async () => ({ ok: true, workspaces: WORKSPACES })),
      listWorkspaceData,
      projectSemanticModels: vi.fn(async () => [])
    },
    projects: {
      files: {
        read: vi.fn(async (_id: string, path: string) =>
          over.rayfinYml && path === 'rayfin/rayfin.yml'
            ? { content: over.rayfinYml }
            : { error: 'not found' }
        ),
        tree: vi.fn(async () => [])
      }
    },
    accounts: {
      fabric: vi.fn(async () => ({
        accounts: [
          { id: 'a', user: 'ana@contoso.com', tenant: 'tenant-1', active: true, shared: true }
        ],
        sharedTokenStore: false
      }))
    },
    auth: { loginRayfin, loginAz, check },
    foundry,
    openExternal
  }
  return { listWorkspaceData, loginRayfin, loginAz, foundry, openExternal }
}

beforeEach(() => localStorage.clear())
afterEach(() => {
  cleanup()
  delete (window as unknown as { api?: unknown }).api
})

const workspaceNames = (): string[] =>
  within(screen.getByRole('listbox', { name: 'Workspaces' }))
    .getAllByRole('option')
    .map((o) => o.textContent ?? '')

describe('Add data and AI: Fabric data', () => {
  it('starts on the app’s workspace with recent ones first, and adds data picked across workspaces', async () => {
    installApi()
    const onAdd = vi.fn()
    const onClose = vi.fn()
    render(
      <ConnectDialog
        project={makeProject('p1')}
        appWorkspaces={[
          { workspace: 'ws-ops', at: 2_000 },
          { workspace: 'ws-app', at: 1_000 }
        ]}
        onClose={onClose}
        onAdd={onAdd}
      />
    )

    expect(await screen.findByRole('checkbox', { name: /Sales/ })).toBeTruthy()
    expect(workspaceNames()).toEqual(['Ops', 'App WSThis app', 'Finance', 'Zeta'])
    expect(screen.getByRole('option', { name: /App WS/ }).getAttribute('aria-selected')).toBe(
      'true'
    )

    fireEvent.click(screen.getByRole('checkbox', { name: /Sales/ }))
    fireEvent.click(screen.getByRole('option', { name: /Finance/ }))
    fireEvent.click(await screen.findByRole('checkbox', { name: /Inventory/ }))
    expect(screen.getByText('2 picked: Sales and Inventory')).toBeTruthy()
    expect(screen.getByRole('option', { name: /App WS/ }).textContent).toContain('1')
    expect(screen.getByRole('tab', { name: /Fabric data/ }).textContent).toContain('2')

    fireEvent.click(screen.getByRole('button', { name: 'Add to message' }))
    const [sources, models] = onAdd.mock.calls[0] as [DataSource[], ModelSource[]]
    expect(sources.map((s) => [s.workspaceId, s.workspaceName, s.item.id])).toEqual([
      ['ws-app', 'App WS', 'm1'],
      ['ws-fin', 'Finance', 'w1']
    ])
    expect(models).toEqual([])
    expect(onClose).toHaveBeenCalled()
    expect(
      connectedFromWorkspaces()
        .map((u) => u.id)
        .sort()
    ).toEqual(['ws-app', 'ws-fin'])
  })

  it('groups the items by kind, offers data agents, and can use a semantic model for questions with Fabric IQ', async () => {
    installApi()
    const onAdd = vi.fn()
    render(<ConnectDialog project={makeProject('p1')} onClose={vi.fn()} onAdd={onAdd} />)

    const items = await screen.findByRole('list', { name: 'Data in App WS' })
    expect(
      within(items)
        .getAllByText(/^(Semantic models|Lakehouses|Data agents)$/)
        .map((h) => h.textContent)
    ).toEqual(['Semantic models', 'Lakehouses', 'Data agents'])
    expect(screen.getByRole('button', { name: 'Data agents 1' })).toBeTruthy()
    // Each row says what the app can do with it.
    expect(
      screen.getByRole('checkbox', { name: /Ask finance/ }).closest('label')?.textContent
    ).toBe('Ask financeAsk questions')
    expect(screen.getByRole('checkbox', { name: /Sales/ }).closest('label')?.textContent).toBe(
      'SalesDAX or questions'
    )

    fireEvent.click(screen.getByRole('checkbox', { name: /Sales/ }))
    const uses = screen.getByRole('group', { name: 'Use Sales for' })
    const dax = within(uses).getByRole('button', { name: 'DAX queries' })
    const questions = within(uses).getByRole('button', { name: 'Questions (Fabric IQ)' })
    expect([dax.getAttribute('aria-pressed'), questions.getAttribute('aria-pressed')]).toEqual([
      'true',
      'false'
    ])
    fireEvent.click(questions)
    // A model is always used for something: DAX can go once questions are on.
    fireEvent.click(dax)
    expect([dax.getAttribute('aria-pressed'), questions.getAttribute('aria-pressed')]).toEqual([
      'false',
      'true'
    ])
    fireEvent.click(questions)
    expect(questions.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByText(/Copilot adds the Fabric IQ connector/)).toBeTruthy()

    fireEvent.click(screen.getByRole('checkbox', { name: /Ask finance/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Add to message' }))
    const [sources] = onAdd.mock.calls[0] as [DataSource[]]
    expect(sources.map((s) => [s.item.id, s.uses])).toEqual([
      ['m1', ['questions']],
      ['a1', undefined]
    ])
  })

  it('opens on one kind of data and marks what the app already connects to', async () => {
    installApi({
      rayfinYml:
        'connectors:\n  - name: orders\n    type: fabric-sqlanalytics\n    config:\n      workspaceId: ws-app\n      itemId: l1\n'
    })
    render(
      <ConnectDialog
        project={makeProject('p1')}
        kind="lakehouse"
        onClose={vi.fn()}
        onAdd={vi.fn()}
      />
    )

    const orders = (await screen.findByRole('checkbox', { name: /orders/ })) as HTMLInputElement
    await waitFor(() => expect(orders.disabled).toBe(true))
    expect(orders.closest('label')?.textContent).toContain('Connected')
    expect(screen.queryByRole('checkbox', { name: /Sales/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Lakehouses 1' }).getAttribute('aria-pressed')).toBe(
      'true'
    )

    fireEvent.click(screen.getByRole('button', { name: 'All 3' }))
    expect(screen.getByRole('checkbox', { name: /Sales/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('option', { name: /Ops/ }))
    expect(
      await screen.findByText(
        'Ops has no semantic models, warehouses, SQL databases, lakehouses or data agents.'
      )
    ).toBeTruthy()
  })

  it('starts from what’s already in the composer, and can take it all out', async () => {
    installApi()
    const onAdd = vi.fn()
    render(
      <ConnectDialog
        project={makeProject('p1')}
        picked={[
          {
            workspaceId: 'ws-fin',
            workspaceName: 'Finance',
            item: { id: 'w1', name: 'Inventory', type: 'Warehouse' }
          }
        ]}
        onClose={vi.fn()}
        onAdd={onAdd}
      />
    )
    expect(await screen.findByText('1 picked: Inventory')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(screen.getByText('Pick Fabric data or AI models to add to your message.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Update' }))
    expect(onAdd).toHaveBeenCalledWith([], [])
  })

  it('asks to sign in when the Fabric session lapsed, then loads your workspaces', async () => {
    const listWorkspaces = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, needsLogin: true })
      .mockResolvedValue({ ok: true, workspaces: WORKSPACES })
    const { loginRayfin } = installApi({ listWorkspaces })
    const onSignedIn = vi.fn()
    render(
      <ConnectDialog
        project={makeProject('p1')}
        onClose={vi.fn()}
        onAdd={vi.fn()}
        onSignedIn={onSignedIn}
      />
    )

    fireEvent.click(await screen.findByRole('button', { name: 'Sign in & retry' }))
    expect(await screen.findByRole('checkbox', { name: /Sales/ })).toBeTruthy()
    expect(loginRayfin).toHaveBeenCalledTimes(1)
    expect(onSignedIn).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: 'Sign in & retry' })).toBeNull()
  })

  it('retries a workspace whose data couldn’t be listed', async () => {
    const listWorkspaceData = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, items: [], error: 'Fabric is busy.' })
      .mockImplementation(async (id: string) => ({ ok: true, items: DATA[id] ?? [] }))
    installApi({ listWorkspaceData })
    render(<ConnectDialog project={makeProject('p1')} onClose={vi.fn()} onAdd={vi.fn()} />)

    expect(await screen.findByText('Fabric is busy.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('checkbox', { name: /Sales/ })).toBeTruthy()
    expect(listWorkspaceData).toHaveBeenCalledTimes(2)
  })

  it('asks for the Azure sign-in your app reads the data with, without holding up the picking', async () => {
    const { loginAz } = installApi({ azureSignedIn: false })
    const onSignedIn = vi.fn()
    const onAdd = vi.fn()
    render(
      <ConnectDialog
        project={makeProject('p1')}
        onClose={vi.fn()}
        onAdd={onAdd}
        onSignedIn={onSignedIn}
      />
    )

    fireEvent.click(await screen.findByRole('checkbox', { name: /Sales/ }))
    expect(await screen.findByText(/reads Fabric data with your Azure sign-in/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to Azure' }))
    await waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(1))
    expect(loginAz).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: 'Sign in to Azure' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Add to message' }))
    expect(onAdd).toHaveBeenCalledTimes(1)
  })
})

describe('Add data and AI: AI models', () => {
  it('lists the models on your Foundry resource, and keeps picks from both tabs', async () => {
    const { foundry } = installApi()
    const onAdd = vi.fn()
    const onClose = vi.fn()
    render(<ConnectDialog project={makeProject('p1')} onClose={onClose} onAdd={onAdd} />)

    fireEvent.click(await screen.findByRole('checkbox', { name: /Sales/ }))
    fireEvent.click(screen.getByRole('tab', { name: /AI models/ }))
    const models = await screen.findByRole('list', { name: 'Models on contoso-ai' })
    expect(
      within(models)
        .getAllByRole('checkbox')
        .map((c) => c.closest('label')?.textContent)
    ).toEqual(['gpt-5.4-mini', 'text-embedding-3-small'])
    expect(models.textContent).toContain('Embeddings')
    expect(screen.getByRole('button', { name: 'Embeddings 1' })).toBeTruthy()
    // The first model's details: that you can call it, and where it's deployed.
    expect(await screen.findByText('You can call this model.')).toBeTruthy()
    expect(foundry.access).toHaveBeenCalledWith(MINE.id)
    expect(screen.getByText('contoso-ai.openai.azure.com').getAttribute('title')).toBe(
      'https://contoso-ai.openai.azure.com/'
    )
    // Down moves to the next model, and the details follow.
    const first = within(models).getByRole('checkbox', { name: /gpt-5.4-mini/ })
    first.focus()
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(
      within(models).getByRole('checkbox', { name: /text-embedding-3-small/ })
    )
    expect(screen.getByRole('heading', { name: 'text-embedding-3-small' })).toBeTruthy()
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Home' })
    expect(document.activeElement).toBe(first)

    // Your resource, then the others you can see; Escape closes the list, not the dialog.
    fireEvent.click(screen.getByRole('button', { name: /contoso-ai/, expanded: false }))
    const resources = screen.getByRole('listbox', { name: 'Foundry resources' })
    expect(
      within(resources)
        .getAllByRole('option')
        .map((o) => o.textContent)
    ).toEqual(['contoso-aiFoundry · eastus2', 'fabrikam-aiFoundry · eastus2'])
    expect(resources.textContent).toContain('Yours')
    expect(resources.textContent).toContain('Other resources you can see')
    fireEvent.keyDown(within(resources).getAllByRole('option')[0], { key: 'Escape' })
    expect(screen.queryByRole('listbox', { name: 'Foundry resources' })).toBeNull()
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.click(within(models).getByRole('checkbox', { name: /gpt-5.4-mini/ }))
    expect(screen.getByRole('tab', { name: /AI models/ }).textContent).toContain('1')
    expect(
      screen.getByRole('button', { name: 'Pick this model' }).getAttribute('aria-pressed')
    ).toBe('true')
    expect(screen.getByText('2 picked: Sales and gpt-5.4-mini')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Add to message' }))
    const [sources, picked] = onAdd.mock.calls[0] as [DataSource[], ModelSource[]]
    expect(sources.map((s) => s.item.name)).toEqual(['Sales'])
    expect(picked.map((m) => [m.resource.name, m.deployment.name, m.auth])).toEqual([
      ['contoso-ai', 'gpt-5.4-mini', 'entra']
    ])
    expect(recentModels().map((m) => m.deployment.name)).toEqual(['gpt-5.4-mini'])
  })

  it('offers Grant me access when your account can’t call a model, and tries the model', async () => {
    const access = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        needsLogin: false,
        canCall: false,
        canGrant: true,
        canUseKey: false,
        role: 'Foundry User'
      })
      .mockResolvedValue({
        ok: true,
        needsLogin: false,
        canCall: true,
        canGrant: true,
        canUseKey: false,
        role: 'Foundry User'
      })
    const { foundry } = installApi({ access })
    render(
      <ConnectDialog project={makeProject('p1')} tab="models" onClose={vi.fn()} onAdd={vi.fn()} />
    )

    expect(
      await screen.findByText(
        'Your Azure account can’t call this model yet. It needs the Foundry User role on contoso-ai.'
      )
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Grant me access' }))
    expect(foundry.grant, 'it asks first').not.toHaveBeenCalled()
    expect(
      screen.getByText(
        'Give ana@contoso.com the Foundry User role on contoso-ai? This changes who can use the resource in Azure.'
      )
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Grant access' }))
    expect(
      await screen.findByText('Access granted. It can take a few minutes to start working.')
    ).toBeTruthy()
    expect(foundry.grant).toHaveBeenCalledWith(MINE.id)

    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message to send to the model' }), {
      key: 'Enter'
    })
    expect(await screen.findByText('Hello from gpt-5.4-mini.')).toBeTruthy()
    expect(foundry.tryModel).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceId: MINE.id,
        deployment: 'gpt-5.4-mini',
        kind: 'chat',
        key: false
      })
    )
    expect(screen.getByText(/1\.2 s · 20 tokens/)).toBeTruthy()
  })

  it('uses a resource’s API key when your account can read it, and says what to ask an admin for', async () => {
    const access = vi.fn(async () => ({
      ok: true,
      needsLogin: false,
      canCall: false,
      canGrant: false,
      canUseKey: true,
      role: 'Foundry User'
    }))
    installApi({ access })
    const onAdd = vi.fn()
    render(
      <ConnectDialog project={makeProject('p1')} tab="models" onClose={vi.fn()} onAdd={onAdd} />
    )

    fireEvent.click(await screen.findByRole('button', { name: /contoso-ai/, expanded: false }))
    fireEvent.click(screen.getByRole('option', { name: /fabrikam-ai/ }))
    expect(await screen.findByRole('list', { name: 'Models on fabrikam-ai' })).toBeTruthy()
    expect(await screen.findByRole('button', { name: 'Copy request for an admin' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Grant me access' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Use an API key instead' }))
    expect((screen.getByRole('radio', { name: 'API key' }) as HTMLInputElement).checked).toBe(true)
    expect(
      screen.getByText('Your app calls it with the resource’s API key, so it doesn’t need a role.')
    ).toBeTruthy()
    // The row's checkbox picks it the way its details say.
    fireEvent.click(screen.getByRole('checkbox', { name: /gpt-6-luna/ }))
    expect(screen.getByText('1 picked: gpt-6-luna')).toBeTruthy()
    expect(
      screen.getByRole('checkbox', { name: /gpt-6-luna/ }).closest('label')?.textContent
    ).toContain('Key')
    fireEvent.click(screen.getByRole('button', { name: 'Add to message' }))
    const [, picked] = onAdd.mock.calls[0] as [DataSource[], ModelSource[]]
    expect(picked.map((m) => [m.deployment.name, m.auth])).toEqual([['gpt-6-luna', 'key']])
  })

  it('asks for an Azure sign-in to find your models, and lists them once you’re signed in', async () => {
    const resources = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        azInstalled: true,
        needsLogin: true,
        resources: [],
        readAt: 0,
        error: 'Sign in'
      })
      .mockResolvedValue({
        ok: true,
        azInstalled: true,
        needsLogin: false,
        user: 'ana@contoso.com',
        resources: [MINE],
        readAt: 1
      })
    const { loginAz } = installApi({ resources })
    render(
      <ConnectDialog project={makeProject('p1')} tab="models" onClose={vi.fn()} onAdd={vi.fn()} />
    )

    expect(
      await screen.findByText('Sign in to Azure to find the AI models you can use.')
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to Azure' }))
    expect(await screen.findByRole('list', { name: 'Models on contoso-ai' })).toBeTruthy()
    expect(loginAz).toHaveBeenCalledOnce()
    expect(resources).toHaveBeenLastCalledWith(true)
  })

  it('says how to get a model when the account sees no Foundry resources', async () => {
    const { openExternal } = installApi({
      resources: vi.fn(async () => ({
        ok: true,
        azInstalled: true,
        needsLogin: false,
        user: 'ana@contoso.com',
        resources: [],
        readAt: 1
      }))
    })
    const onOpenAccounts = vi.fn()
    render(
      <ConnectDialog
        project={makeProject('p1')}
        tab="models"
        onClose={vi.fn()}
        onAdd={vi.fn()}
        onOpenAccounts={onOpenAccounts}
      />
    )

    expect(
      await screen.findByText(
        'ana@contoso.com can’t see any Microsoft Foundry resources. Deploy a model in Microsoft Foundry, then refresh.'
      )
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Open Microsoft Foundry' }))
    expect(openExternal).toHaveBeenCalledWith('https://ai.azure.com/')
    fireEvent.click(screen.getByRole('button', { name: 'Switch the Azure account' }))
    expect(onOpenAccounts).toHaveBeenCalledOnce()
  })

  it('shows the models on all your resources together, grouped by what they do', async () => {
    installApi({
      resources: vi.fn(async () => ({
        ok: true,
        azInstalled: true,
        needsLogin: false,
        user: 'ana@contoso.com',
        resources: [MINE, MINE2, THEIRS],
        readAt: 1
      }))
    })
    render(
      <ConnectDialog project={makeProject('p1')} tab="models" onClose={vi.fn()} onAdd={vi.fn()} />
    )

    const models = await screen.findByRole('list', { name: 'Models on your resources' })
    await waitFor(() => expect(within(models).getAllByRole('checkbox')).toHaveLength(4))
    expect(
      within(models)
        .getAllByRole('checkbox')
        .map((c) => c.closest('label')?.textContent)
    ).toEqual([
      'gpt-5.4-minicontoso-ai',
      'gpt-6-lunacontoso-labs',
      'text-embedding-3-smallcontoso-ai',
      'model-routercontoso-labs'
    ])
    expect(
      screen.getByRole('button', { name: /All your resources/, expanded: false }).textContent
    ).toContain('2')
    expect(
      screen
        .getAllByRole('button', { name: /^(All|Chat|Embeddings|Other) \d$/ })
        .map((b) => b.textContent)
    ).toEqual(['All 4', 'Chat 2', 'Embeddings 1', 'Other 1'])
  })
})
