import type { JSX } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { StudioProject, SupportingFabricState, SupportingItemsView as View } from '@shared/ipc'
import SupportingItemsView from './SupportingItemsView'
import { clearFabricInfo } from '../blueprint/fabricInfo'
import { ToastProvider } from '../../toast'
import supportingEn from '../../i18n/locales/en/supporting.json'
import problemSource from '../../../../../src-tauri/src/services/supporting_items/mod.rs?raw'

afterEach(() => {
  cleanup()
  clearFabricInfo()
  vi.unstubAllGlobals()
})

const project = { id: 'p1', name: 'Retail', path: 'C:/apps/retail' } as StudioProject
const WS = { id: '11111111-2222-4333-8444-555555555555', name: 'Contoso Apps' }
const LAKE = 'aaaaaaaa-1111-4222-8333-444444444444'
const MODEL = 'bbbbbbbb-1111-4222-8333-444444444444'

const view: View = {
  available: true,
  on: true,
  workspace: WS,
  items: [
    {
      key: 'k-lake',
      folder: 'Retail.Lakehouse',
      name: 'Retail',
      type: 'Lakehouse',
      status: 'applied',
      itemId: LAKE,
      summary: { tables: 2, columns: 0, measures: 0, relationships: 0, sources: [] },
      tables: [
        {
          name: 'orders',
          source: 'supporting-items/Retail.Lakehouse/data/orders.csv',
          bytes: 2048,
          rows: 120,
          loadedAt: new Date(Date.now() - 3_600_000).toISOString(),
          changed: false
        },
        {
          name: 'returns',
          source: 'supporting-items/Retail.Lakehouse/data/returns.csv',
          bytes: 512,
          changed: true,
          loadedAt: new Date(Date.now() - 3_600_000).toISOString()
        }
      ],
      url: `https://app.fabric.microsoft.com/groups/${WS.id}/lakehouses/${LAKE}`
    },
    {
      key: 'k-model',
      folder: 'Retail sales.SemanticModel',
      name: 'Retail sales',
      type: 'SemanticModel',
      status: 'applied',
      itemId: MODEL,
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
            args: [`https://onelake.dfs.fabric.microsoft.com/${WS.id}/${LAKE}`],
            local: false,
            item: 'Retail'
          }
        ]
      }
    }
  ]
}

function api(fabric: SupportingFabricState[] = []): Record<string, unknown> {
  const stub = {
    openExternal: vi.fn(() => Promise.resolve()),
    chat: { setPlugin: vi.fn(() => Promise.resolve(['supporting-items'])) },
    supportingItems: {
      fabric: vi.fn(() => Promise.resolve(fabric)),
      list: vi.fn(() => Promise.resolve({ ...view, items: [] })),
      remove: vi.fn()
    }
  }
  vi.stubGlobal('api', stub)
  return stub
}

const page = (
  items: View,
  props: Partial<Parameters<typeof SupportingItemsView>[0]> = {}
): JSX.Element => (
  <ToastProvider>
    <SupportingItemsView
      project={project}
      items={items}
      usedItemIds={new Set()}
      onChanged={vi.fn()}
      onOpenFile={vi.fn()}
      onSendToChat={vi.fn()}
      {...props}
    />
  </ToastProvider>
)
const show = (...of: Parameters<typeof page>): ReturnType<typeof render> => render(page(...of))

describe('SupportingItemsView', () => {
  it('turns supporting items on for an app that has them off', async () => {
    const stub = api()
    const onChanged = vi.fn()
    const onPluginsChanged = vi.fn()
    show({ available: true, on: false, items: [] }, { onChanged, onPluginsChanged })
    expect(screen.getByText('Supporting items are off for this app')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Turn on for this app' }))
    await waitFor(() => expect(onPluginsChanged).toHaveBeenCalled())
    expect((stub.chat as { setPlugin: unknown }).setPlugin).toHaveBeenCalledWith(
      'p1',
      'supporting-items',
      true
    )
    expect(onChanged).toHaveBeenCalledWith(expect.objectContaining({ on: true }))
  })

  it('says when the app’s chat has them off, and turns them on from the list', async () => {
    const stub = api()
    const onPluginsChanged = vi.fn()
    show({ ...view, on: false }, { onPluginsChanged })
    expect(
      screen.getByText(/off in this app’s chat, so Copilot can’t apply or refresh them/)
    ).toBeTruthy()
    // What needs the chat isn't offered while it's off.
    expect(screen.queryByRole('button', { name: /Connect with Copilot/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Turn on for this app' }))
    await waitFor(() => expect(onPluginsChanged).toHaveBeenCalled())
    expect((stub.chat as { setPlugin: unknown }).setPlugin).toHaveBeenCalledWith(
      'p1',
      'supporting-items',
      true
    )
  })

  it('lists a lakehouse’s tables, and warns that deleting it deletes its data', async () => {
    api([{ key: 'k-lake', exists: true, tables: ['orders', 'returns'], needsSignIn: false }])
    show(view)
    expect(screen.getByText('orders.csv · 2 KB · 120 rows')).toBeTruthy()
    expect(screen.getByText('Changed since it loaded')).toBeTruthy()
    expect(await screen.findByText('2 tables in Fabric')).toBeTruthy()
    // Its model reads it with Direct Lake.
    expect(screen.getByText('Direct Lake from the Retail lakehouse')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: /Delete in Fabric/ })[0])
    expect(
      screen.getByText(/deletes the lakehouse Retail from Contoso Apps, with every file/)
    ).toBeTruthy()
  })

  it('forgets how an item stood once it’s deleted in Fabric', async () => {
    const refreshedAt = new Date(Date.now() - 3_700_000).toISOString()
    api([{ key: 'k-model', exists: true, refresh: 'succeeded', refreshedAt, needsSignIn: false }])
    const { rerender } = show(view)
    expect(await screen.findByText('Refreshed 1 hour ago')).toBeTruthy()
    // Deleted from here, with their folders kept.
    const items = view.items.map((i) => ({ ...i, itemId: undefined, status: 'notCreated' as const }))
    rerender(page({ ...view, items }))
    expect(screen.getAllByText('Not created yet')).toHaveLength(2)
    expect(screen.queryByText('Refreshed 1 hour ago')).toBeNull()
    // Created again, it's another item.
    rerender(page({ ...view, items: view.items.map((i) => ({ ...i, itemId: `new-${i.itemId}` })) }))
    expect(screen.queryByText('Refreshed 1 hour ago')).toBeNull()
  })

  it('offers to connect a model the app doesn’t read yet, through the chat', async () => {
    api()
    const onSendToChat = vi.fn()
    show(view, { onSendToChat })
    fireEvent.click(await screen.findByRole('button', { name: /Connect with Copilot/ }))
    expect(onSendToChat).toHaveBeenCalledWith(
      'Connect Retail sales',
      expect.stringContaining('rayfin connector add')
    )
    cleanup()
    api()
    show(view, { usedItemIds: new Set([MODEL]) })
    expect(screen.queryByRole('button', { name: /Connect with Copilot/ })).toBeNull()
    expect(await screen.findByText('Used by the app')).toBeTruthy()
  })

  it('asks to sign in to Fabric again, with the account menu’s action', async () => {
    api([{ key: 'k-model', needsSignIn: true }])
    const onRefreshAuth = vi.fn()
    show(view, { onRefreshAuth })
    fireEvent.click(await screen.findByRole('button', { name: /Refresh Fabric authentication/ }))
    expect(onRefreshAuth).toHaveBeenCalled()
  })

  it('shows a notebook’s latest run and the tables it left, and runs it through the chat', async () => {
    const NOTEBOOK = 'cccccccc-1111-4222-8333-444444444444'
    const runUrl = `https://app.fabric.microsoft.com/groups/${WS.id}/synapsenotebooks/${NOTEBOOK}/snapshots/j1`
    const stub = api([
      {
        key: 'k-lake',
        exists: true,
        tables: ['orders', 'returns', 'sales_by_month'],
        needsSignIn: false
      },
      {
        key: 'k-nb',
        exists: true,
        run: 'failed',
        ranAt: new Date(Date.now() - 600_000).toISOString(),
        runUrl,
        needsSignIn: false
      }
    ])
    const onSendToChat = vi.fn()
    const onOpenFile = vi.fn()
    const lake = {
      ...view.items[0],
      written: [
        {
          name: 'sales_by_month',
          notebook: 'Clean sales',
          writtenAt: new Date(Date.now() - 600_000).toISOString()
        }
      ]
    }
    show(
      {
        ...view,
        items: [
          lake,
          {
            key: 'k-nb',
            folder: 'Clean sales.Notebook',
            name: 'Clean sales',
            type: 'Notebook',
            status: 'applied',
            itemId: NOTEBOOK,
            notebook: { lakehouse: 'Retail', cells: 2, sqlCells: 0, writes: ['sales_by_month'] }
          }
        ]
      },
      { onSendToChat, onOpenFile }
    )
    expect(screen.getByText('Runs on the Retail lakehouse · 2 cells')).toBeTruthy()
    expect(screen.getByText(/Written by Clean sales/)).toBeTruthy()
    expect(await screen.findByText(/Latest run failed/)).toBeTruthy()
    // A notebook isn't connected to the app, and has no model to view.
    expect(screen.queryByRole('button', { name: /Connect with Copilot/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Open latest run/ }))
    expect((stub.openExternal as ReturnType<typeof vi.fn>).mock.calls[0]).toEqual([runUrl])
    fireEvent.click(screen.getByRole('button', { name: /Run with Copilot/ }))
    expect(onSendToChat).toHaveBeenCalledWith(
      'Run Clean sales',
      expect.stringContaining('fabricator_run_supporting_notebook')
    )
    fireEvent.click(screen.getAllByRole('button', { name: /Open definition/ })[1])
    expect(onOpenFile).toHaveBeenCalledWith(
      'supporting-items/Clean sales.Notebook/notebook-content.py'
    )
  })

  describe('with a notebook that ran before', () => {
    const hoursAgo = (hours: number): string => new Date(Date.now() - hours * 3_600_000 - 60_000).toISOString()
    const items: View = {
      ...view,
      items: [
        { ...view.items[0], written: [{ name: 'sales_by_month', notebook: 'Clean sales', writtenAt: hoursAgo(72) }] },
        {
          key: 'k-nb', folder: 'Clean sales.Notebook', name: 'Clean sales', type: 'Notebook', status: 'applied', itemId: 'n',
          notebook: {
            lakehouse: 'Retail', cells: 2, sqlCells: 0, writes: ['sales_by_month'], writesMore: true, deletes: ['staging'], deletesMore: true, reads: ['orders', 'Bronze.returns'],
            sources: [
              { kind: 'lakehouse', detail: 'Landing (Contoso Data)' },
              { kind: 'lakehouse', detail: 'dddddddd-1111-4222-8333-444444444444 (eeeeeeee-1111-4222-8333-444444444444)' }
            ]
          }
        }
      ]
    }
    const run = (state: Partial<SupportingFabricState>): SupportingFabricState[] => [
      { key: 'k-nb', exists: true, needsSignIn: false, ...state }
    ]

    it('dates its tables by a later run that Fabric started, not by one that failed', async () => {
      api(run({ run: 'succeeded', ranAt: hoursAgo(1) }))
      show(items)
      expect(screen.getByText('Reads orders and Bronze.returns')).toBeTruthy()
      expect(screen.getByText('Writes sales_by_month and tables it names as it runs')).toBeTruthy()
      expect(screen.getByText('Deletes staging and tables it names as it runs')).toBeTruthy()
      // A lakehouse the code has only the id of has no name to show.
      const reached = screen.getByRole('list', { name: 'Reaches outside the app' })
      expect([...reached.children].map((li) => li.textContent)).toEqual([
        'Lakehouse Landing (Contoso Data)',
        'A lakehouse in OneLake'
      ])
      expect(screen.getByText('Written by Clean sales 3 days ago')).toBeTruthy()
      expect((await screen.findByText('Ran 1 hour ago')).title).toMatch(/^Ran 1 hour ago · .*\d{4}/)
      expect(screen.getByText('Written by Clean sales 1 hour ago')).toBeTruthy()
      cleanup()
      clearFabricInfo()
      api(run({ run: 'failed', ranAt: hoursAgo(1) }))
      show(items)
      expect(await screen.findByText('Latest run failed 1 hour ago')).toBeTruthy()
      expect(screen.getByText('Written by Clean sales 3 days ago')).toBeTruthy()
    })

    it('says it hasn’t run only when Fabric has no runs of it, nor Fabricator', async () => {
      const unrun = { ...items, items: [view.items[0], items.items[1]] }
      const after = async (fabric: SupportingFabricState[], shown: View): Promise<string | undefined> => {
        cleanup()
        clearFabricInfo()
        api(fabric)
        show(shown)
        await waitFor(() => expect(screen.queryByText(/Checking/)).toBeNull())
        return screen.queryByText(/^(?:Not run yet|Ran )/)?.textContent ?? undefined
      }
      expect(await after(run({ run: 'never' }), unrun)).toBe('Not run yet')
      // Fabric couldn't list its runs.
      expect(await after(run({}), unrun)).toBeUndefined()
      expect(await after([], items)).toBe('Ran 3 days ago')
      // Fabric forgets old runs.
      expect(await after(run({ run: 'never' }), items)).toBe('Ran 3 days ago')
    })
  })

  it('says in words every problem the core can find in a folder', () => {
    // Each code Fabricator's core describes for Copilot, as `"code" =>` in Problem::message.
    const codes = [...problemSource.matchAll(/^\s+"([a-z][a-z0-9-]+)" =>/gm)].map((m) => m[1])
    expect(codes).toContain('lakehouse-name')
    const described = Object.keys(supportingEn.problem)
    expect(codes.filter((code) => !described.includes(code))).toEqual([])
  })
})
