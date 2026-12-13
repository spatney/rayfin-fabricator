import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { SupportingReview, SupportingReviewItem } from '@shared/ipc'
import { SupportingReviewCard } from './SupportingReviewCard'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const item = (over: Partial<SupportingReviewItem> = {}): SupportingReviewItem => ({
  key: 'k1',
  name: 'Sales',
  type: 'SemanticModel',
  folder: 'supporting-items/Sales.SemanticModel',
  change: 'create',
  summary: {
    tables: 4,
    columns: 23,
    measures: 12,
    relationships: 3,
    storage: 'import',
    sources: [
      {
        kind: 'Snowflake',
        function: 'Snowflake.Databases',
        args: ['xy.snowflakecomputing.com', 'COMPUTE_WH'],
        local: false
      }
    ]
  },
  state: 'pending',
  ...over
})

const review = (over: Partial<SupportingReview> = {}): SupportingReview => ({
  id: 'r1',
  kind: 'apply',
  state: 'pending',
  reason: 'the monthly revenue dashboard',
  workspace: { id: 'w1', name: 'Finance analytics' },
  account: 'ana@contoso.com',
  items: [item()],
  ...over
})

describe('SupportingReviewCard', () => {
  it('shows where, as whom and what before anything changes, and approves on the button', () => {
    const onResolve = vi.fn()
    const onViewModel = vi.fn()
    render(
      <SupportingReviewCard
        review={review()}
        busy={false}
        onResolve={onResolve}
        onViewModel={onViewModel}
      />
    )
    expect(screen.getByRole('heading', { name: 'Create Sales in Fabric?' })).toBeTruthy()
    expect(screen.getByText('Purpose: the monthly revenue dashboard')).toBeTruthy()
    expect(screen.getByText('Finance analytics')).toBeTruthy()
    expect(screen.getByText('ana@contoso.com')).toBeTruthy()
    expect(screen.getByText('4 tables · 23 columns · 12 measures · 3 relationships')).toBeTruthy()
    expect(
      screen.getByText('Import from Snowflake (xy.snowflakecomputing.com · COMPUTE_WH)')
    ).toBeTruthy()
    expect(
      screen.getByText(
        'Supporting items aren’t part of the Rayfin app. Publish doesn’t change them.'
      )
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /View model/ }))
    expect(onViewModel).toHaveBeenCalledWith(expect.objectContaining({ key: 'k1' }))
    // The action comes first, as on the chat's plan card.
    const [approve, decline] = screen
      .getAllByRole('button')
      .filter((b) => ['Create in Fabric', 'Don’t apply'].includes(b.textContent ?? ''))
    expect([approve.textContent, decline.textContent]).toEqual(['Create in Fabric', 'Don’t apply'])
    fireEvent.click(approve)
    expect(onResolve).toHaveBeenLastCalledWith(true, undefined)
    fireEvent.click(decline)
    expect(onResolve).toHaveBeenLastCalledWith(false)
  })

  it('shows the tables a new lakehouse loads, from which files, and who uploads them', () => {
    render(
      <SupportingReviewCard
        review={review({
          uploadsAs: 'ana@contoso.onmicrosoft.com',
          items: [
            item({
              name: 'Retail',
              type: 'Lakehouse',
              folder: 'supporting-items/Retail.Lakehouse',
              summary: { tables: 2, columns: 6, measures: 0, relationships: 0, sources: [] },
              tables: [
                {
                  name: 'orders',
                  source: 'supporting-items/Retail.Lakehouse/data/orders.csv',
                  format: 'csv',
                  files: 1,
                  bytes: 2_310_000,
                  rows: 48_213,
                  columns: ['OrderId', 'Amount'],
                  change: 'load',
                  state: 'pending'
                },
                {
                  name: 'events',
                  source: 'supporting-items/Retail.Lakehouse/data/events',
                  format: 'parquet',
                  files: 3,
                  bytes: 900_000,
                  change: 'load',
                  state: 'pending'
                }
              ]
            })
          ]
        })}
        busy={false}
        onResolve={vi.fn()}
        onViewModel={vi.fn()}
      />
    )
    expect(screen.getByRole('heading', { name: 'Create Retail in Fabric?' })).toBeTruthy()
    expect(screen.getByText('ana@contoso.onmicrosoft.com')).toBeTruthy()
    expect(screen.getByText('2 tables to load · 3.1 MB')).toBeTruthy()
    expect(screen.getByText('orders.csv · 2.2 MB · 48,213 rows')).toBeTruthy()
    expect(screen.getByText('events (3 files) · 879 KB')).toBeTruthy()
    expect(screen.getByText('2 columns: OrderId, Amount')).toBeTruthy()
    expect(screen.getAllByText('New table')).toHaveLength(2)
    // A lakehouse has no model to view.
    expect(screen.queryByRole('button', { name: /View model/ })).toBeNull()
  })

  it('follows each table as it uploads and loads, and says which didn’t load and why', () => {
    const table = {
      source: 'supporting-items/Retail.Lakehouse/data/orders.csv',
      format: 'csv' as const,
      files: 1,
      bytes: 1000,
      change: 'load' as const
    }
    const lake = (over: Partial<SupportingReviewItem>): SupportingReviewItem =>
      item({
        name: 'Retail',
        type: 'Lakehouse',
        folder: 'supporting-items/Retail.Lakehouse',
        ...over
      })
    render(
      <SupportingReviewCard
        review={review({
          state: 'working',
          items: [
            lake({
              state: 'working',
              itemId: 'l1',
              tables: [
                { ...table, name: 'orders', state: 'done' },
                { ...table, name: 'returns', state: 'working', phase: 'uploading' },
                { ...table, name: 'stores', state: 'pending' }
              ]
            })
          ]
        })}
        busy={false}
        onResolve={vi.fn()}
      />
    )
    expect(screen.getByRole('heading', { name: 'Creating Retail in Fabric…' })).toBeTruthy()
    expect(screen.getByText('Loaded')).toBeTruthy()
    expect(screen.getByText('Uploading…')).toBeTruthy()
    expect(screen.getByText('Loading data…')).toBeTruthy()
    cleanup()
    render(
      <SupportingReviewCard
        review={review({
          state: 'failed',
          items: [
            lake({
              state: 'failed',
              itemId: 'l1',
              error: 'One of its tables didn’t load.',
              tables: [
                { ...table, name: 'orders', state: 'done' },
                { ...table, name: 'returns', state: 'failed', error: 'Column count mismatch.' }
              ]
            })
          ]
        })}
        busy={false}
        onResolve={vi.fn()}
      />
    )
    // It's in Fabric: only some of its data didn't load.
    expect(screen.getByRole('heading', { name: 'Not all of Retail’s data loaded' })).toBeTruthy()
    expect(screen.getByText('Column count mismatch.')).toBeTruthy()
    expect(screen.getByText('Didn’t load')).toBeTruthy()
    expect(screen.queryByText('One of its tables didn’t load.')).toBeNull()
    expect(screen.getByText(/Copilot sees what went wrong too/)).toBeTruthy()
  })

  it('says which items wait their turn while a card of several works', () => {
    render(
      <SupportingReviewCard
        review={review({
          state: 'working',
          items: [
            item({ state: 'working', startedAt: 1_000 }),
            item({ key: 'k2', name: 'Budget', state: 'pending' })
          ]
        })}
        busy={false}
        onResolve={vi.fn()}
      />
    )
    expect(screen.getByText('Creating…')).toBeTruthy()
    expect(screen.getByText('Waiting')).toBeTruthy()
    expect(screen.queryByText('New')).toBeNull()
  })

  it('says a Direct Lake model reads the app’s lakehouse, and is refreshed once it’s applied', () => {
    render(
      <SupportingReviewCard
        review={review({
          items: [
            item({
              frames: true,
              summary: {
                tables: 2,
                columns: 9,
                measures: 4,
                relationships: 1,
                storage: 'directLake',
                sources: [
                  {
                    kind: 'Fabric Lakehouse',
                    function: 'AzureStorage.DataLake',
                    args: ['https://onelake.dfs.fabric.microsoft.com/w/l'],
                    local: false,
                    item: 'Retail'
                  }
                ]
              }
            })
          ]
        })}
        busy={false}
        onResolve={vi.fn()}
      />
    )
    expect(screen.getByText('Direct Lake from the Retail lakehouse')).toBeTruthy()
    expect(screen.getByText(/once it’s applied, Fabricator refreshes it/)).toBeTruthy()
  })

  it('lists what an update changes, warns about edits made in Fabric, and the checks it found', () => {
    render(
      <SupportingReviewCard
        review={review({
          items: [
            item({
              change: 'update',
              drift: true,
              changes: [
                { op: 'added', kind: 'table', name: 'Returns', fields: [] },
                {
                  op: 'changed',
                  kind: 'measure',
                  table: 'Sales',
                  name: 'Total Revenue',
                  fields: ['expression']
                }
              ],
              moreChanges: 2,
              checks: [
                {
                  code: 'one-side-key',
                  table: 'Customer',
                  column: 'CustomerKey',
                  detail: 'Sales[CustomerKey]'
                }
              ]
            })
          ]
        })}
        busy={false}
        onResolve={vi.fn()}
      />
    )
    expect(screen.getByText('Adds the table Returns')).toBeTruthy()
    expect(screen.getByText('Changes the measure Sales[Total Revenue] (expression)')).toBeTruthy()
    expect(screen.getByText('…and 2 more changes')).toBeTruthy()
    expect(screen.getByText(/Someone changed it in Fabric/)).toBeTruthy()
    expect(
      screen.getByText(
        'Customer[CustomerKey] has to be unique and never blank, or the refresh fails: Sales[CustomerKey] relies on it.'
      )
    ).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Update in Fabric' })).toBeTruthy()
  })

  it('asks for a workspace when the app has none, and approves with the one picked', async () => {
    vi.stubGlobal('api', {
      supportingItems: {
        workspaces: vi.fn(() =>
          Promise.resolve({
            recent: [{ id: 'w1', name: 'Apps' }],
            others: [{ id: 'w2', name: 'Sales team' }]
          })
        )
      }
    })
    const onResolve = vi.fn()
    render(
      <SupportingReviewCard
        review={review({ workspace: undefined, pickWorkspace: true, projectId: 'p1' })}
        busy={false}
        onResolve={onResolve}
      />
    )
    const approve = screen.getByRole('button', { name: 'Create in Fabric' }) as HTMLButtonElement
    expect(approve.disabled).toBe(true)
    expect(approve.title).toBe('Choose a workspace first')
    const pick = (await screen.findByRole('combobox', {
      name: 'Choose a workspace'
    })) as HTMLSelectElement
    // The workspaces the user's apps are published to come first.
    expect([...pick.querySelectorAll('optgroup')].map((g) => g.label)).toEqual([
      'Recent',
      'All workspaces'
    ])
    expect([...pick.options].map((o) => o.textContent)).toEqual([
      'Choose a workspace',
      'Apps',
      'Sales team'
    ])
    fireEvent.change(pick, { target: { value: 'w2' } })
    await waitFor(() => expect(approve.disabled).toBe(false))
    fireEvent.click(approve)
    expect(onResolve).toHaveBeenLastCalledWith(true, { id: 'w2', name: 'Sales team' })
  })

  it('marks the workspaces the card’s items can’t go in, and doesn’t let the user pick them', async () => {
    vi.stubGlobal('api', {
      supportingItems: {
        workspaces: vi.fn(() =>
          Promise.resolve({
            recent: [{ id: 'w1', name: 'Apps' }],
            others: [
              { id: 'w2', name: 'Pro team', unusable: 'none' },
              { id: 'w3', name: 'Paused', unusable: 'paused' },
              { id: 'w4', name: 'PPU', unusable: 'notFabric' }
            ]
          })
        )
      }
    })
    const options = async (items: SupportingReviewItem[]): Promise<[string | null, boolean][]> => {
      render(
        <SupportingReviewCard
          review={review({ workspace: undefined, pickWorkspace: true, projectId: 'p1', items })}
          busy={false}
          onResolve={vi.fn()}
        />
      )
      const pick = (await screen.findByRole('combobox', {
        name: 'Choose a workspace'
      })) as HTMLSelectElement
      return [...pick.options].slice(1).map((o) => [o.textContent, o.disabled])
    }
    const lake = item({
      type: 'Lakehouse',
      name: 'Sales',
      folder: 'supporting-items/Sales.Lakehouse'
    })
    expect(await options([lake])).toEqual([
      ['Apps', false],
      ['Pro team (no capacity)', true],
      ['Paused (capacity paused)', true],
      ['PPU (Power BI items only)', true]
    ])
    expect(screen.getByText(/have no running Fabric capacity/)).toBeTruthy()
    cleanup()

    // An Import model goes in any of them but the one whose capacity is paused.
    expect(await options([item()])).toEqual([
      ['Apps', false],
      ['Pro team', false],
      ['Paused (capacity paused)', true],
      ['PPU', false]
    ])
    expect(screen.queryByText(/have no running Fabric capacity/)).toBeNull()
  })

  it('creates a workspace on a capacity the user chooses, and picks it', async () => {
    const createWorkspace = vi
      .fn()
      .mockRejectedValueOnce('There’s already a workspace named “Sales”. Choose another name.')
      .mockResolvedValueOnce({ id: 'w9', name: 'Sales data' })
    vi.stubGlobal('api', {
      supportingItems: {
        workspaces: vi.fn(() =>
          Promise.resolve({ recent: [], others: [{ id: 'w1', name: 'Apps' }] })
        ),
        capacities: vi.fn(() =>
          Promise.resolve([
            { id: 'c1', displayName: 'Contoso P1', sku: 'P1', region: 'East US' },
            { id: 'c2', displayName: 'Trial', sku: 'FTL64', region: 'West Europe' },
            { id: 'c3', displayName: 'Reserved', sku: 'PP3', unusable: 'notFabric' }
          ])
        ),
        createWorkspace
      }
    })
    const onResolve = vi.fn()
    render(
      <SupportingReviewCard
        review={review({ workspace: undefined, pickWorkspace: true, projectId: 'p1' })}
        busy={false}
        onResolve={onResolve}
      />
    )
    const approve = screen.getByRole('button', { name: 'Create in Fabric' }) as HTMLButtonElement
    fireEvent.change(await screen.findByRole('combobox', { name: 'Choose a workspace' }), {
      target: { value: 'w1' }
    })
    await waitFor(() => expect(approve.disabled).toBe(false))

    // Until the new workspace exists, nothing is picked.
    fireEvent.click(screen.getByRole('button', { name: /New workspace/ }))
    expect(approve.disabled).toBe(true)
    const capacity = (await screen.findByRole('combobox', {
      name: 'Capacity'
    })) as HTMLSelectElement
    expect([...capacity.options].map((o) => [o.textContent, o.disabled])).toEqual([
      ['Choose a capacity', false],
      ['Contoso P1 · P1 · East US', false],
      ['Trial · FTL64 · West Europe', false],
      ['Reserved · PP3 (Power BI items only)', true]
    ])
    const create = screen.getByRole('button', { name: 'Create workspace' }) as HTMLButtonElement
    fireEvent.change(screen.getByRole('textbox', { name: 'Workspace name' }), {
      target: { value: ' Sales ' }
    })
    expect(create.disabled).toBe(true)
    fireEvent.change(capacity, { target: { value: 'c2' } })
    fireEvent.click(create)
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'There’s already a workspace named “Sales”. Choose another name.'
    )
    expect(createWorkspace).toHaveBeenLastCalledWith('p1', 'Sales', 'c2')

    fireEvent.change(screen.getByRole('textbox', { name: 'Workspace name' }), {
      target: { value: 'Sales data' }
    })
    fireEvent.click(create)
    const pick = (await screen.findByRole('combobox', {
      name: 'Choose a workspace'
    })) as HTMLSelectElement
    expect(pick.value).toBe('w9')
    expect([...pick.options].map((o) => o.textContent)).toEqual([
      'Choose a workspace',
      'Sales data',
      'Apps'
    ])
    fireEvent.click(approve)
    expect(onResolve).toHaveBeenLastCalledWith(true, { id: 'w9', name: 'Sales data' })
  })

  it('picks the one capacity a new workspace can go on, and offers a trial when there is none', async () => {
    const capacities = vi
      .fn()
      .mockResolvedValueOnce([
        { id: 'c1', displayName: 'Trial', sku: 'FTL64' },
        { id: 'c2', displayName: 'Analytics', sku: 'F8', unusable: 'paused' }
      ])
      .mockResolvedValueOnce([
        { id: 'c2', displayName: 'Analytics', sku: 'F8', unusable: 'paused' }
      ])
    const open = vi.fn(() => Promise.resolve())
    vi.stubGlobal('api', {
      openExternal: open,
      supportingItems: {
        workspaces: vi.fn(() => Promise.resolve({ recent: [], others: [] })),
        capacities
      }
    })
    render(
      <SupportingReviewCard
        review={review({ workspace: undefined, pickWorkspace: true, projectId: 'p1' })}
        busy={false}
        onResolve={vi.fn()}
      />
    )
    // With no workspace to pick, the user can still make one.
    expect(await screen.findByText(/Create one with New workspace/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /New workspace/ }))
    const capacity = (await screen.findByRole('combobox', {
      name: 'Capacity'
    })) as HTMLSelectElement
    expect(capacity.value).toBe('c1')
    expect([...capacity.options].map((o) => o.textContent)).toContain('Analytics · F8 (paused)')

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: /New workspace/ }))
    expect(await screen.findByText(/Lakehouses and notebooks need a Fabric capacity/)).toBeTruthy()
    expect(screen.queryByRole('combobox', { name: 'Capacity' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Start a free trial' }))
    expect(open).toHaveBeenCalledWith(
      'https://learn.microsoft.com/fabric/fundamentals/fabric-trial'
    )
  })

  it('allows the rest of the session’s changes, once a workspace is picked, and says when it didn’t ask', async () => {
    vi.stubGlobal('api', {
      supportingItems: {
        workspaces: vi.fn(() =>
          Promise.resolve({ recent: [{ id: 'w1', name: 'Apps' }], others: [] })
        )
      }
    })
    const onResolve = vi.fn()
    render(
      <SupportingReviewCard
        review={review({ workspace: undefined, pickWorkspace: true, projectId: 'p1' })}
        busy={false}
        onResolve={onResolve}
      />
    )
    const allowAll = screen.getByRole('button', {
      name: 'Allow all this session'
    }) as HTMLButtonElement
    expect(allowAll.disabled).toBe(true)
    fireEvent.change(await screen.findByRole('combobox', { name: 'Choose a workspace' }), {
      target: { value: 'w1' }
    })
    await waitFor(() => expect(allowAll.disabled).toBe(false))
    fireEvent.click(allowAll)
    expect(onResolve).toHaveBeenLastCalledWith(true, { id: 'w1', name: 'Apps' }, true)

    cleanup()
    render(
      <SupportingReviewCard
        review={review({
          state: 'working',
          allowedInSession: true,
          items: [item({ state: 'working' })]
        })}
        busy={false}
        onResolve={onResolve}
      />
    )
    expect(
      screen.getByText(
        'Approved without asking: you allowed changes to supporting items for this session.'
      )
    ).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Allow all this session' })).toBeNull()
  })

  it('says why the workspaces could not be listed, and lists them again on request', async () => {
    const workspaces = vi
      .fn()
      .mockRejectedValueOnce(new Error('Sign in to Fabric again, then try again.'))
      .mockResolvedValueOnce({ recent: [], others: [{ id: 'w2', name: 'Sales team' }] })
    vi.stubGlobal('api', { supportingItems: { workspaces } })
    render(
      <SupportingReviewCard
        review={review({ workspace: undefined, pickWorkspace: true, projectId: 'p1' })}
        busy={false}
        onResolve={vi.fn()}
      />
    )
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain(
      'Couldn’t list your workspaces. Sign in to Fabric again, then try again.'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    const pick = (await screen.findByRole('combobox', {
      name: 'Choose a workspace'
    })) as HTMLSelectElement
    expect(pick.querySelector('optgroup')).toBeNull()
    // As the app's Fabric account, which creates its supporting items.
    expect(workspaces.mock.calls).toEqual([['p1'], ['p1']])
  })

  it('links to the model in Fabric when Fabricator can’t start its refresh', () => {
    const open = vi.fn(() => Promise.resolve())
    vi.stubGlobal('api', { openExternal: open })
    render(
      <SupportingReviewCard
        review={review({
          kind: 'refresh',
          state: 'failed',
          items: [
            item({
              change: 'refresh',
              state: 'failed',
              refreshInFabric: true,
              url: 'https://app.powerbi.com/groups/w/datasets/m/details'
            })
          ]
        })}
        busy={false}
        onResolve={vi.fn()}
      />
    )
    expect(screen.getByText(/Open the model in Fabric, select Refresh now/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Open in Fabric' }))
    expect(open).toHaveBeenCalledWith('https://app.powerbi.com/groups/w/datasets/m/details')
  })

  it('says how a refresh went, with where to set credentials', () => {
    const open = vi.fn(() => Promise.resolve())
    vi.stubGlobal('api', { openExternal: open })
    render(
      <SupportingReviewCard
        review={review({
          kind: 'refresh',
          state: 'failed',
          items: [
            item({
              change: 'refresh',
              state: 'failed',
              errors: ['The credentials for Snowflake are missing.'],
              needsCredentials: true,
              settingsUrl: 'https://app.powerbi.com/groups/w1/settings/datasets/i1'
            })
          ]
        })}
        busy={false}
        onResolve={vi.fn()}
      />
    )
    expect(screen.getByRole('heading', { name: 'Sales didn’t refresh' })).toBeTruthy()
    expect(screen.getByText('The credentials for Snowflake are missing.')).toBeTruthy()
    // Publish has nothing to do with a refresh.
    expect(screen.queryByText(/Publish doesn’t change them/)).toBeNull()
    expect(screen.getByText(/Its data source needs credentials/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Refresh' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Open its settings/ }))
    expect(open).toHaveBeenCalledWith('https://app.powerbi.com/groups/w1/settings/datasets/i1')
  })

  const notebook = (over: Partial<SupportingReviewItem> = {}): SupportingReviewItem =>
    item({
      key: 'nb',
      name: 'Clean sales',
      type: 'Notebook',
      folder: 'supporting-items/Clean sales.Notebook',
      summary: { tables: 0, columns: 0, measures: 0, relationships: 0, sources: [] },
      notebook: {
        lakehouse: 'Sales',
        cells: 3,
        sqlCells: 1,
        parameters: ['run_date'],
        writes: ['orders_clean', 'sales_by_month'],
        sources: [
          { kind: 'secret', detail: 'snowflake-password (kv-sales)' },
          { kind: 'token', detail: 'storage' }
        ]
      },
      ...over
    })

  it('shows where a new notebook runs, what it writes and what it reaches outside the app', () => {
    render(
      <SupportingReviewCard
        review={review({ items: [notebook()] })}
        busy={false}
        onResolve={vi.fn()}
        onViewModel={vi.fn()}
      />
    )
    expect(screen.getByRole('heading', { name: 'Create Clean sales in Fabric?' })).toBeTruthy()
    expect(screen.getByText('Runs on the Sales lakehouse · 3 cells, 1 in Spark SQL')).toBeTruthy()
    expect(screen.getByText('Writes orders_clean and sales_by_month')).toBeTruthy()
    expect(screen.getByText('A run can set run_date')).toBeTruthy()
    const reaches = screen.getByRole('list', { name: 'Reaches outside the app' })
    expect(reaches.textContent).toContain('Key Vault secret snowflake-password (kv-sales)')
    expect(reaches.textContent).toContain('Your sign-in to Azure Storage')
    expect(screen.getByText(/Creating it doesn’t run it/)).toBeTruthy()
    // A notebook has no model to view.
    expect(screen.queryByRole('button', { name: /View model/ })).toBeNull()
  })

  it('asks before a notebook runs, then says what its run wrote and links to it', () => {
    const onResolve = vi.fn()
    const open = vi.fn(() => Promise.resolve())
    vi.stubGlobal('api', { openExternal: open })
    const run = (over: Partial<SupportingReviewItem>): SupportingReview =>
      review({
        kind: 'run',
        reason: 'the monthly sales tables',
        items: [notebook({ change: 'run', parameters: ['run_date = 2026-12-01'], ...over })]
      })
    render(<SupportingReviewCard review={run({})} busy={false} onResolve={onResolve} />)
    expect(screen.getByRole('heading', { name: 'Run Clean sales in Fabric?' })).toBeTruthy()
    // The values this run sets, rather than every one it could.
    expect(screen.getByText('With run_date = 2026-12-01')).toBeTruthy()
    expect(screen.queryByText('A run can set run_date')).toBeNull()
    expect(screen.getByRole('list', { name: 'Reaches outside the app' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Run in Fabric' }))
    expect(onResolve).toHaveBeenLastCalledWith(true, undefined)
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }))
    expect(onResolve).toHaveBeenLastCalledWith(false)
    cleanup()

    render(
      <SupportingReviewCard
        review={{
          ...run({
            state: 'done',
            startedAt: 1_000,
            finishedAt: 152_000,
            written: [{ name: 'sales_by_month', rows: 24 }, { name: 'orders_clean' }],
            runUrl: 'https://app.fabric.microsoft.com/groups/w1/synapsenotebooks/n1/snapshots/j1'
          }),
          state: 'done'
        }}
        busy={false}
        onResolve={onResolve}
      />
    )
    expect(screen.getByRole('heading', { name: 'Ran Clean sales in Fabric' })).toBeTruthy()
    expect(screen.getByText('Wrote sales_by_month (24 rows) and orders_clean')).toBeTruthy()
    expect(screen.getByText('Took 2:31')).toBeTruthy()
    // Its approval showed what it reaches and writes: the record keeps to where it ran.
    expect(screen.getByText('Runs on the Sales lakehouse · 3 cells, 1 in Spark SQL')).toBeTruthy()
    expect(screen.queryByRole('list', { name: 'Reaches outside the app' })).toBeNull()
    expect(screen.queryByText('Writes orders_clean and sales_by_month')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Open the run in Fabric/ }))
    expect(open).toHaveBeenCalledWith(
      'https://app.fabric.microsoft.com/groups/w1/synapsenotebooks/n1/snapshots/j1'
    )
  })

  it('says it reads why a run failed, then shows what Python said and the line it stopped at', () => {
    const failedRun = (
      over: Partial<SupportingReviewItem>,
      state: SupportingReview['state']
    ): SupportingReview =>
      review({ kind: 'run', state, items: [notebook({ change: 'run', ...over })] })
    render(
      <SupportingReviewCard
        review={failedRun({ state: 'working', phase: 'diagnosing', startedAt: 1_000 }, 'working')}
        busy={false}
        onResolve={vi.fn()}
      />
    )
    // The run is over: the card says so while it reads why.
    expect(
      screen.getByRole('heading', { name: 'Clean sales didn’t run: reading why…' })
    ).toBeTruthy()
    expect(screen.getByText('Reading the error…')).toBeTruthy()
    expect(screen.getByText(/reads why from the run’s log/)).toBeTruthy()
    expect(screen.queryByText(/Spark takes a minute/)).toBeNull()
    cleanup()

    render(
      <SupportingReviewCard
        review={failedRun(
          {
            state: 'failed',
            errors: ["NameError: name 'min_amount' is not defined"],
            failedAt: { line: 2, code: 'print(min_amount)' }
          },
          'failed'
        )}
        busy={false}
        onResolve={vi.fn()}
      />
    )
    expect(screen.getByText("NameError: name 'min_amount' is not defined")).toBeTruthy()
    expect(screen.getByText('At line 2 of the cell that failed:')).toBeTruthy()
    expect(screen.getByText('print(min_amount)').tagName).toBe('CODE')
  })

  it('folds a card the user turned down, or that was never answered, to one line', () => {
    render(
      <SupportingReviewCard
        review={review({ state: 'declined' })}
        busy={false}
        onResolve={vi.fn()}
      />
    )
    expect(screen.getByText('You didn’t apply this')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
    cleanup()
    render(
      <SupportingReviewCard
        review={review({ state: 'interrupted', items: [item({ state: 'working' })] })}
        busy={false}
        onResolve={vi.fn()}
      />
    )
    expect(screen.getByText(/Stopped before it finished/)).toBeTruthy()
  })
})
