import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { McpServer } from '@shared/ipc'
import type { ModelSource } from '@renderer/foundryModels'
import { AddMenu, PluginsMenu } from './ComposerMenus'
import { offeredPlugins } from './plugins'

afterEach(cleanup)

const MINI: ModelSource = {
  resource: {
    id: '/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/contoso-ai',
    name: 'contoso-ai',
    kind: 'AIServices',
    location: 'eastus2',
    subscriptionId: '11111111-2222-3333-4444-555555555555',
    resourceGroup: 'rg',
    endpoint: 'https://contoso-ai.openai.azure.com/',
    keysAllowed: false,
    yours: true
  },
  deployment: {
    name: 'gpt-5.4-mini',
    model: 'gpt-5.4-mini',
    format: 'OpenAI',
    capabilities: ['chatCompletion']
  },
  auth: 'entra'
}

function renderMenu(over: { imageNote?: string; recentModels?: ModelSource[] } = {}) {
  const handlers = {
    onImage: vi.fn(),
    onConnectData: vi.fn(),
    onConnectModels: vi.fn(),
    onAddModel: vi.fn(),
    onBrowse: vi.fn()
  }
  render(
    <AddMenu
      attaching={false}
      imageNote={over.imageNote}
      recentModels={over.recentModels}
      {...handlers}
    />
  )
  const open = (): HTMLElement => {
    fireEvent.click(screen.getByRole('button', { name: 'Add images, files, data or AI' }))
    return screen.getByRole('menu', { name: 'Add' })
  }
  return { ...handlers, open }
}

describe('AddMenu', () => {
  it('opens the kinds of Fabric data beside the menu, each opening Add data and AI on its kind', () => {
    const { open, onConnectData } = renderMenu()
    const menu = open()
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((i) => i.textContent)
    ).toEqual(['ImageOr paste', 'Files and folders…', 'Fabric data', 'AI modelsFoundry'])

    fireEvent.click(within(menu).getByRole('menuitem', { name: /Fabric data/ }))
    const kinds = screen.getByRole('menu', { name: 'Fabric data' })
    expect(within(kinds).getAllByRole('menuitem').map((i) => i.textContent)).toEqual([
      'Semantic modelDAX or questions',
      'WarehouseRead & write',
      'SQL databaseRead & write',
      'LakehouseRead-only',
      'Data agentAsk questions',
      'Browse all Fabric data…'
    ])
    fireEvent.click(within(kinds).getByRole('menuitem', { name: /Warehouse/ }))
    expect(onConnectData).toHaveBeenLastCalledWith('warehouse')
    expect(screen.queryByRole('menu')).toBeNull()

    // From the keyboard: → opens the list, ← closes it.
    fireEvent.keyDown(within(open()).getByRole('menuitem', { name: /Fabric data/ }), { key: 'ArrowRight' })
    const list = screen.getByRole('menu', { name: 'Fabric data' })
    fireEvent.keyDown(within(list).getByRole('menuitem', { name: /Lakehouse/ }), { key: 'ArrowLeft' })
    expect(screen.queryByRole('menu', { name: 'Fabric data' })).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: /Fabric data/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Browse all Fabric data…' }))
    expect(onConnectData).toHaveBeenLastCalledWith()
  })

  it('opens AI models at once without recent models, and offers the recent ones beside the menu', () => {
    const first = renderMenu()
    fireEvent.click(within(first.open()).getByRole('menuitem', { name: /AI models/ }))
    expect(first.onConnectModels).toHaveBeenCalledOnce()
    expect(screen.queryByRole('menu')).toBeNull()

    cleanup()
    const { open, onAddModel, onConnectModels } = renderMenu({ recentModels: [MINI] })
    fireEvent.keyDown(within(open()).getByRole('menuitem', { name: /AI models/ }), {
      key: 'ArrowRight'
    })
    const models = screen.getByRole('menu', { name: 'AI models' })
    expect(
      within(models)
        .getAllByRole('menuitem')
        .map((i) => i.textContent)
    ).toEqual(['gpt-5.4-minicontoso-ai', 'Browse all AI models…'])
    fireEvent.click(within(models).getByRole('menuitem', { name: /gpt-5.4-mini/ }))
    expect(onAddModel).toHaveBeenLastCalledWith(MINI)
    expect(screen.queryByRole('menu')).toBeNull()

    fireEvent.click(within(open()).getByRole('menuitem', { name: /AI models/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Browse all AI models…' }))
    expect(onConnectModels).toHaveBeenCalledOnce()
  })

  it('says why images can’t be added, and browses this computer for files and folders in one dialog', () => {
    const { open, onImage, onBrowse } = renderMenu({ imageNote: 'o3-mini can’t read images' })
    const menu = open()
    const image = within(menu).getByRole('menuitem', { name: /Image/ }) as HTMLButtonElement
    expect(image.disabled).toBe(true)
    expect(image.textContent).toContain('o3-mini can’t read images')
    fireEvent.click(image)
    expect(onImage).not.toHaveBeenCalled()
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Files and folders…' }))
    expect(onBrowse).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu'), 'it closes the menu').toBeNull()
  })
})

describe('PluginsMenu', () => {
  function renderPlugins(
    over: {
      on?: string[]
      workIq?: boolean
      disabled?: boolean
      supportingItems?: boolean
      supportingAllowed?: boolean
    } = {}
  ) {
    const onToggle = vi.fn()
    const onLearnMore = vi.fn()
    const onAllowSupporting = vi.fn()
    render(
      <PluginsMenu
        plugins={offeredPlugins({ workIq: over.workIq })}
        servers={[]}
        on={over.on ?? []}
        supportingItems={over.supportingItems}
        supportingAllowed={over.supportingAllowed}
        onAllowSupporting={onAllowSupporting}
        disabled={over.disabled}
        onToggle={onToggle}
        onLearnMore={onLearnMore}
      />
    )
    return { onToggle, onLearnMore, onAllowSupporting }
  }

  it('allows supporting items’ changes for the rest of the session, while they’re on', () => {
    renderPlugins({ supportingItems: true })
    fireEvent.click(screen.getByRole('button', { name: 'Plugins' }))
    expect(screen.queryByRole('menuitemcheckbox', { name: /Allow all changes/ })).toBeNull()

    cleanup()
    const { onAllowSupporting } = renderPlugins({ supportingItems: true, on: ['supporting-items'] })
    fireEvent.click(screen.getByRole('button', { name: 'Plugins: Supporting items' }))
    const allow = screen.getByRole('menuitemcheckbox', { name: /Allow all changes this session/ })
    expect(allow.getAttribute('aria-checked')).toBe('false')
    expect(screen.getByText('Asks you first')).toBeTruthy()
    fireEvent.click(allow)
    expect(onAllowSupporting).toHaveBeenLastCalledWith(true)

    cleanup()
    const allowed = renderPlugins({
      supportingItems: true,
      on: ['supporting-items'],
      supportingAllowed: true
    })
    fireEvent.click(screen.getByRole('button', { name: 'Plugins: Supporting items' }))
    expect(screen.getByText('Allowed this session')).toBeTruthy()
    fireEvent.click(
      screen.getByRole('menuitemcheckbox', { name: /Allow all changes this session/ })
    )
    expect(allowed.onAllowSupporting).toHaveBeenLastCalledWith(false)
  })

  it('offers Supporting items on their own, as changing Fabric with approval, only while offered', () => {
    const { onToggle } = renderPlugins({ supportingItems: true })
    fireEvent.click(screen.getByRole('button', { name: 'Plugins' }))
    const supporting = screen.getByRole('menuitemcheckbox', { name: /Supporting items/ })
    expect(supporting.getAttribute('aria-checked')).toBe('false')
    // It shipped: no longer marked as an experiment.
    expect(supporting.textContent).not.toContain('Experiment')
    expect(screen.getByText('Changes Fabric')).toBeTruthy()
    expect(screen.getByText('Asks you first')).toBeTruthy()
    fireEvent.click(supporting)
    expect(onToggle).toHaveBeenLastCalledWith('supporting-items', true)

    // On, the pill names it beside the plugins that read.
    cleanup()
    renderPlugins({ supportingItems: true, on: ['fabric-iq', 'supporting-items'] })
    fireEvent.click(screen.getByRole('button', { name: 'Plugins: Fabric IQ, Supporting items' }))
    expect(
      screen
        .getByRole('menuitemcheckbox', { name: /Supporting items/ })
        .getAttribute('aria-checked')
    ).toBe('true')

    // Not offered (a team app): neither shown nor named, even when on.
    cleanup()
    renderPlugins({ on: ['supporting-items'] })
    fireEvent.click(screen.getByRole('button', { name: 'Plugins' }))
    expect(screen.queryByRole('menuitemcheckbox', { name: /Supporting items/ })).toBeNull()
    expect(screen.queryByText('Changes Fabric')).toBeNull()
  })

  it('offers Fabric IQ, off to start, and Work IQ only while its experiment is on', () => {
    const { onToggle } = renderPlugins()
    fireEvent.click(screen.getByRole('button', { name: 'Plugins' }))
    const fabric = screen.getByRole('menuitemcheckbox', { name: /Fabric IQ/ })
    expect(screen.getAllByRole('menuitemcheckbox')).toEqual([fabric])
    expect(fabric.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(fabric)
    expect(onToggle).toHaveBeenLastCalledWith('fabric-iq', true)
    // Switching a plugin leaves the menu open for the next one.
    expect(screen.getByRole('menu', { name: 'Plugins & tools' })).toBeTruthy()
    expect(screen.getByText('0 enabled')).toBeTruthy()

    cleanup()
    renderPlugins({ workIq: true })
    fireEvent.click(screen.getByRole('button', { name: 'Plugins' }))
    const work = screen.getByRole('menuitemcheckbox', { name: /Work IQ/ })
    expect(work.textContent).toContain('Experiment')
  })

  it('names the plugins that are on, which turn off from the menu', () => {
    const { onToggle, onLearnMore } = renderPlugins({ on: ['work-iq', 'fabric-iq'], workIq: true })
    fireEvent.click(screen.getByRole('button', { name: 'Plugins: Fabric IQ, Work IQ' }))
    expect(screen.getByText('2 enabled')).toBeTruthy()
    const work = screen.getByRole('menuitemcheckbox', { name: /Work IQ/ })
    expect(work.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(work)
    expect(onToggle).toHaveBeenLastCalledWith('work-iq', false)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Learn about plugins' }))
    expect(onLearnMore).toHaveBeenCalledOnce()
    expect(screen.queryByRole('menu')).toBeNull()

    // Without its experiment, Work IQ is neither named nor offered, even when it was on.
    cleanup()
    renderPlugins({ on: ['work-iq'] })
    expect(screen.getByRole('button', { name: 'Plugins' })).toBeTruthy()
  })

  it('can’t be changed while the assistant is working', () => {
    renderPlugins({ on: ['fabric-iq'], disabled: true })
    const trigger = screen.getByRole('button', { name: 'Plugins: Fabric IQ' }) as HTMLButtonElement
    expect(trigger.disabled).toBe(true)
  })

  it('counts the plugins that are on when the composer has no room for their names', () => {
    render(
      <PluginsMenu
        plugins={offeredPlugins({ workIq: true })}
        servers={[]}
        on={['fabric-iq', 'work-iq']}
        onToggle={vi.fn()}
        compact
      />
    )
    const trigger = screen.getByRole('button', { name: 'Plugins: Fabric IQ, Work IQ' })
    expect(trigger.textContent).toBe('2')
    // An unseen copy of the names stays, to measure whether they fit again.
    const ghost = document.querySelector('.pl-pill-ghost')
    expect(ghost?.getAttribute('aria-hidden')).toBe('true')
    expect(ghost?.textContent).toBe('Fabric IQ, Work IQ')
  })

  describe('with your MCP servers', () => {
    const servers: McpServer[] = [
      {
        id: 'chart',
        name: 'Charts',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@antv/mcp-server-chart'],
        readOnly: false,
        addedAt: '2026-10-31T00:00:00Z'
      },
      {
        id: 'learn',
        name: 'Microsoft Learn',
        transport: 'http',
        url: 'https://learn.microsoft.com/api/mcp',
        readOnly: true,
        addedAt: '2026-10-31T00:00:00Z'
      }
    ]

    function renderWithServers(list: McpServer[], on: string[] = []) {
      const onToggle = vi.fn()
      const onManageServers = vi.fn()
      render(
        <PluginsMenu
          plugins={offeredPlugins()}
          servers={list}
          on={on}
          onToggle={onToggle}
          onManageServers={onManageServers}
        />
      )
      return { onToggle, onManageServers }
    }

    it('lists your servers under their own heading, each off until turned on in this chat', () => {
      const { onToggle, onManageServers } = renderWithServers(servers, ['mcp:learn', 'fabric-iq'])
      fireEvent.click(screen.getByRole('button', { name: 'Plugins: Fabric IQ, Microsoft Learn' }))
      const menu = screen.getByRole('menu', { name: 'Plugins & tools' })
      expect(menu.textContent).toContain('MCP servers')
      expect(menu.textContent).not.toContain('Experiment')
      const charts = within(menu).getByRole('menuitemcheckbox', { name: /Charts/ })
      expect(charts.getAttribute('aria-checked')).toBe('false')
      expect(charts.textContent).toContain('npx -y @antv/mcp-server-chart')
      expect(charts.textContent).not.toContain('Read-only')
      const learn = within(menu).getByRole('menuitemcheckbox', { name: /Microsoft Learn/ })
      expect(learn.getAttribute('aria-checked')).toBe('true')
      expect(learn.textContent).toContain('Read-only')
      expect(learn.textContent).toContain('learn.microsoft.com/api/mcp')
      fireEvent.click(charts)
      expect(onToggle).toHaveBeenLastCalledWith('mcp:chart', true)
      fireEvent.click(learn)
      expect(onToggle).toHaveBeenLastCalledWith('mcp:learn', false)
      // Not every plugin only reads any more.
      expect(menu.textContent).toContain('An MCP server can do whatever its tools do.')
      fireEvent.click(within(menu).getByRole('menuitem', { name: 'Manage MCP servers…' }))
      expect(onManageServers).toHaveBeenLastCalledWith(false)
      expect(screen.queryByRole('menu')).toBeNull()
    })

    it('offers adding the first server', () => {
      const { onManageServers } = renderWithServers([])
      fireEvent.click(screen.getByRole('button', { name: 'Plugins' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Add an MCP server…' }))
      expect(onManageServers).toHaveBeenLastCalledWith(true)
      expect(screen.queryByRole('menuitem', { name: 'Make a tool with Copilot…' })).toBeNull()
    })

    it('offers making a tool with Copilot, with its experiment on', () => {
      const onMakeTool = vi.fn()
      render(
        <PluginsMenu
          plugins={offeredPlugins()}
          servers={[]}
          on={[]}
          onToggle={vi.fn()}
          onManageServers={vi.fn()}
          onMakeTool={onMakeTool}
        />
      )
      fireEvent.click(screen.getByRole('button', { name: 'Plugins' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Make a tool with Copilot…' }))
      expect(onMakeTool).toHaveBeenCalledOnce()
      expect(screen.queryByRole('menu')).toBeNull()
    })
  })
})
