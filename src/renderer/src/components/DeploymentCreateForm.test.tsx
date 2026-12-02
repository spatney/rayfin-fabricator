import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type {
  FabricWorkspace,
  FabricWorkspacesResult,
  ProcResult,
  ProUnsupported
} from '@shared/ipc'
import { deferred } from '../../test/deferred'
import DeploymentCreateForm from './DeploymentCreateForm'

function installApi(loginRayfin: ReturnType<typeof vi.fn> = vi.fn(() => Promise.resolve({ ok: true, exitCode: 0 }))): void {
  ;(window as unknown as { api: unknown }).api = {
    auth: {
      loginRayfin
    },
    fabric: {
      listCapacities: vi.fn(() => Promise.resolve({ ok: true, capacities: [] })),
      createWorkspace: vi.fn(() => Promise.resolve({ ok: true }))
    },
    openExternal: vi.fn()
  }
}

beforeEach(() => {
  installApi()
})

afterEach(() => {
  cleanup()
  delete (window as unknown as { api?: unknown }).api
})

describe('DeploymentCreateForm Fabric reauth', () => {
  it('asks you to sign in without showing why the list needed it as an error', () => {
    render(
      <DeploymentCreateForm
        wsResult={{
          ok: false,
          needsLogin: true,
          error: 'Silent token acquisition failed and interactive login was not allowed'
        }}
        loadingWs={false}
        onReload={vi.fn()}
        onSubmit={vi.fn()}
      />
    )
    expect(screen.getByRole('button', { name: 'Sign in to Fabric' })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText(/Silent token acquisition/)).toBeNull()
  })

  it('signs in and reloads workspaces when Fabric login is needed', async () => {
    const loginRayfin = vi.fn(() => Promise.resolve({ ok: true, exitCode: 0 }))
    const onReload = vi.fn()
    const onSignedIn = vi.fn()
    installApi(loginRayfin)

    render(
      <DeploymentCreateForm
        wsResult={{ ok: false, needsLogin: true }}
        loadingWs={false}
        onReload={onReload}
        onSignedIn={onSignedIn}
        onSubmit={() => {}}
      />
    )

    expect(screen.getByText('Sign in to Microsoft Fabric to list your workspaces.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to Fabric' }))

    await waitFor(() => expect(loginRayfin).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(onReload).toHaveBeenCalledTimes(1))
    // The parent must be told a sign-in happened so it can refresh the app-level
    // Fabric auth state (e.g. the app bar's account menu), not just reload workspaces.
    await waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(1))
  })

  it('surfaces the failure reason when Fabric sign-in fails (issue #17)', async () => {
    const loginRayfin = vi.fn(() =>
      Promise.resolve({
        ok: false,
        exitCode: 1,
        error: '❌ Login failed: AADSTS50020 user from a different tenant'
      })
    )
    const onReload = vi.fn()
    const onSignedIn = vi.fn()
    installApi(loginRayfin)

    render(
      <DeploymentCreateForm
        wsResult={{ ok: false, needsLogin: true }}
        loadingWs={false}
        onReload={onReload}
        onSignedIn={onSignedIn}
        onSubmit={() => {}}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Sign in to Fabric' }))

    await waitFor(() => expect(loginRayfin).toHaveBeenCalledTimes(1))
    // The reason is shown inline instead of the button silently resetting.
    await screen.findByText(/Login failed: AADSTS50020/)
    // A failed sign-in must not reload workspaces or claim a successful sign-in.
    expect(onReload).not.toHaveBeenCalled()
    expect(onSignedIn).not.toHaveBeenCalled()
  })

  it('surfaces a rejected sign-in and releases the button without reloading', async () => {
    const loginRayfin = vi.fn().mockRejectedValue('Sign-in bridge disconnected')
    const onReload = vi.fn()
    const onSignedIn = vi.fn()
    installApi(loginRayfin)
    render(
      <DeploymentCreateForm
        wsResult={{ ok: false, needsLogin: true }}
        loadingWs={false}
        onReload={onReload}
        onSignedIn={onSignedIn}
        onSubmit={vi.fn()}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to Fabric' }))

    expect((await screen.findByRole('alert')).textContent).toContain('Sign-in bridge disconnected')
    expect((screen.getByRole('button', { name: 'Sign in to Fabric' }) as HTMLButtonElement).disabled).toBe(false)
    expect(onReload).not.toHaveBeenCalled()
    expect(onSignedIn).not.toHaveBeenCalled()
  })

  it('waits for auth verification and stops reloading when it rejects', async () => {
    const verification = deferred<void>()
    const onReload = vi.fn()
    render(
      <DeploymentCreateForm
        wsResult={{ ok: false, needsLogin: true }}
        loadingWs={false}
        onReload={onReload}
        onSignedIn={() => verification.promise}
        onSubmit={vi.fn()}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to Fabric' }))
    await act(async () => {})
    expect(onReload).not.toHaveBeenCalled()
    expect((screen.getByRole('button', { name: 'Signing in…' }) as HTMLButtonElement).disabled).toBe(true)

    await act(async () => verification.reject(new Error('Could not verify the new session')))
    expect(screen.getByRole('alert').textContent).toContain('Could not verify the new session')
    expect(onReload).not.toHaveBeenCalled()
  })

  it('does not run sign-in callbacks after the form is dismissed', async () => {
    const login = deferred<ProcResult>()
    installApi(vi.fn(() => login.promise))
    const onReload = vi.fn()
    const onSignedIn = vi.fn()
    const view = render(
      <DeploymentCreateForm
        wsResult={{ ok: false, needsLogin: true }}
        loadingWs={false}
        onReload={onReload}
        onSignedIn={onSignedIn}
        onSubmit={vi.fn()}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to Fabric' }))
    view.unmount()
    await act(async () => login.resolve({ ok: true, exitCode: 0 }))
    expect(onSignedIn).not.toHaveBeenCalled()
    expect(onReload).not.toHaveBeenCalled()
  })

  it.each(['loading', 'expired', 'removed'])('blocks a cached workspace selection when %s', async (failure) => {
    const initial: FabricWorkspacesResult = {
      ok: true,
      workspaces: [{ id: 'ws1', displayName: 'App workspace', capacityKind: 'fabric', eligible: true }]
    }
    const onSubmit = vi.fn()
    const props = { wsResult: initial, loadingWs: false, onReload: vi.fn(), onSubmit }
    const view = render(<DeploymentCreateForm {...props} />)
    fireEvent.click(screen.getByRole('button', { name: /App workspace/ }))
    expect((screen.getByRole('button', { name: 'Publish' }) as HTMLButtonElement).disabled).toBe(false)

    view.rerender(
      <DeploymentCreateForm
        {...props}
        loadingWs={failure === 'loading'}
        wsResult={failure === 'loading' ? initial : failure === 'expired' ? { ok: false, needsLogin: true } : { ok: true, workspaces: [] }}
      />
    )
    const submit = screen.getByRole('button', { name: 'Publish' }) as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    fireEvent.click(submit)
    fireEvent.keyDown(screen.getByPlaceholderText('e.g. Production'), { key: 'Enter' })
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('surfaces capacity authentication failures and blocks workspace creation', async () => {
    vi.mocked(window.api.fabric.listCapacities).mockResolvedValueOnce({
      ok: false,
      needsLogin: true,
      error: 'Fabric session expired while loading capacities'
    })
    render(
      <DeploymentCreateForm
        wsResult={{ ok: true, workspaces: [] }}
        loadingWs={false}
        onReload={vi.fn()}
        onSubmit={vi.fn()}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: '+ New workspace' }))
    expect((await screen.findByRole('alert')).textContent).toContain('Fabric session expired')
    fireEvent.change(screen.getByPlaceholderText('New workspace name'), { target: { value: 'Draft name' } })
    fireEvent.keyDown(screen.getByPlaceholderText('New workspace name'), { key: 'Enter' })
    expect(window.api.fabric.createWorkspace).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Sign in to Fabric' })).toBeTruthy()
  })

  it('reloads capacities after successful recovery without losing the workspace name', async () => {
    vi.mocked(window.api.fabric.listCapacities)
      .mockResolvedValueOnce({ ok: false, needsLogin: true, error: 'Session expired' })
      .mockResolvedValueOnce({
        ok: true,
        capacities: [{ id: 'cap1', displayName: 'Capacity One', kind: 'fabric', eligible: true }]
      })
    render(
      <DeploymentCreateForm
        wsResult={{ ok: true, workspaces: [] }}
        loadingWs={false}
        onReload={vi.fn()}
        onSignedIn={vi.fn()}
        onSubmit={vi.fn()}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: '+ New workspace' }))
    await screen.findByRole('alert')
    const name = screen.getByPlaceholderText('New workspace name') as HTMLInputElement
    fireEvent.change(name, { target: { value: 'Keep this workspace name' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in to Fabric' }))

    await screen.findByRole('option', { name: /Capacity One/ })
    expect(name.value).toBe('Keep this workspace name')
    expect(window.api.fabric.listCapacities).toHaveBeenCalledTimes(2)
    expect(window.api.fabric.createWorkspace).not.toHaveBeenCalled()
    expect((screen.getByRole('button', { name: 'Create workspace' }) as HTMLButtonElement).disabled).toBe(false)
  })
})

describe('DeploymentCreateForm replace check', () => {
  const workspaces: FabricWorkspacesResult = {
    ok: true,
    workspaces: [
      { id: 'w1', displayName: 'Sales apps', capacityKind: 'fabric', sku: 'F2', eligible: true },
      { id: 'w2', displayName: 'Development', capacityKind: 'fabric', sku: 'F4', eligible: true }
    ]
  }

  it('holds Publish while checking, and asks before replacing a same-named app', async () => {
    const check = deferred<{ itemName: string; conflict?: string }>()
    const checkTarget = vi.fn((ws: string) =>
      ws === 'w1' ? check.promise : Promise.resolve({ itemName: 'notes' })
    )
    const onSubmit = vi.fn()
    render(
      <DeploymentCreateForm
        wsResult={workspaces}
        loadingWs={false}
        onReload={vi.fn()}
        onSubmit={onSubmit}
        submitLabel="Publish app"
        checkTarget={checkTarget}
      />
    )
    const deploy = screen.getByRole('button', { name: 'Publish app' }) as HTMLButtonElement

    fireEvent.click(screen.getByText('Sales apps'))
    expect(checkTarget).toHaveBeenCalledWith('w1')
    expect(screen.getByRole('status').textContent).toContain('Checking Sales apps')
    expect(deploy.disabled).toBe(true)

    await act(async () => check.resolve({ itemName: 'notes', conflict: 'Notes' }))
    expect(screen.getByRole('alert').textContent).toContain('Sales apps already has an app named “Notes”')
    expect(deploy.disabled).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Replace it anyway' }))
    expect(screen.getByRole('alert').textContent).toContain(
      'Publishing will replace the app “Notes”'
    )
    expect(deploy.disabled).toBe(false)

    // Another workspace without that app publishes normally.
    fireEvent.click(screen.getByText('Development'))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(deploy.disabled).toBe(false)
    fireEvent.click(deploy)
    expect(onSubmit).toHaveBeenCalledWith('Development', 'w2', undefined)
  })

  it('publishes into an app the workspace has, when you pick one', async () => {
    const checkTarget = vi.fn(() =>
      Promise.resolve({ itemName: 'notes', apps: ['Budget', 'Trip logger'] })
    )
    const onSubmit = vi.fn()
    render(
      <DeploymentCreateForm
        wsResult={workspaces}
        loadingWs={false}
        onReload={vi.fn()}
        onSubmit={onSubmit}
        submitLabel="Publish app"
        checkTarget={checkTarget}
      />
    )
    fireEvent.click(screen.getByText('Sales apps'))
    const app = (await screen.findByRole('combobox', { name: 'App' })) as HTMLSelectElement
    expect([...app.options].map((o) => o.text)).toEqual([
      'A new app named “notes”',
      'Budget',
      'Trip logger'
    ])
    expect(screen.queryByRole('alert')).toBeNull()

    fireEvent.change(app, { target: { value: 'Trip logger' } })
    expect(screen.getByRole('alert').textContent).toBe(
      'Publishing replaces the app “Trip logger” in Sales apps with this one.'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Publish app' }))
    expect(onSubmit).toHaveBeenLastCalledWith('Trip logger', 'w1', 'Trip logger')

    // The pick is for that workspace only.
    fireEvent.click(screen.getByText('Development'))
    await waitFor(() => expect(checkTarget).toHaveBeenCalledWith('w2'))
    expect(
      ((await screen.findByRole('combobox', { name: 'App' })) as HTMLSelectElement).value
    ).toBe('')
    fireEvent.click(screen.getByRole('button', { name: 'Publish app' }))
    expect(onSubmit).toHaveBeenLastCalledWith('Development', 'w2', undefined)
  })

  it('picking another app settles a same-named one, which the default replaces only when you say', async () => {
    const checkTarget = vi.fn(() =>
      Promise.resolve({ itemName: 'notes', conflict: 'Notes', apps: ['Budget', 'Notes'] })
    )
    const onSubmit = vi.fn()
    render(
      <DeploymentCreateForm
        wsResult={workspaces}
        loadingWs={false}
        onReload={vi.fn()}
        onSubmit={onSubmit}
        submitLabel="Publish app"
        checkTarget={checkTarget}
      />
    )
    fireEvent.click(screen.getByText('Sales apps'))
    const app = (await screen.findByRole('combobox', { name: 'App' })) as HTMLSelectElement
    expect([...app.options].map((o) => o.text)).toEqual(['Notes (same name as this app)', 'Budget'])
    const deploy = screen.getByRole('button', { name: 'Publish app' }) as HTMLButtonElement
    expect(deploy.disabled).toBe(true)

    fireEvent.change(app, { target: { value: 'Budget' } })
    expect(deploy.disabled).toBe(false)
    expect(screen.getByRole('alert').textContent).toContain('replaces the app “Budget”')
    fireEvent.click(deploy)
    expect(onSubmit).toHaveBeenLastCalledWith('Budget', 'w1', 'Budget')
  })

  it('never blocks publishing when the check fails', async () => {
    const checkTarget = vi.fn(() => Promise.reject(new Error('offline')))
    render(
      <DeploymentCreateForm
        wsResult={workspaces}
        loadingWs={false}
        onReload={vi.fn()}
        onSubmit={vi.fn()}
        submitLabel="Publish app"
        checkTarget={checkTarget}
      />
    )
    fireEvent.click(screen.getByText('Development'))
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: 'Publish app' }) as HTMLButtonElement).disabled
      ).toBe(false)
    )
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('DeploymentCreateForm recent workspaces', () => {
  const ws = (id: string, displayName: string, eligible = true): FabricWorkspace => ({
    id,
    displayName,
    capacityKind: eligible ? 'fabric' : 'none',
    sku: eligible ? 'F2' : undefined,
    eligible
  })

  /** The eligible list top to bottom: headings as `# Heading`, then workspace names. */
  const listed = (): string[] =>
    [...screen.getByRole('listbox').children].map((el) =>
      el.classList.contains('ws-group-label')
        ? `# ${el.textContent}`
        : (el.querySelector('.ws-item-name')?.textContent ?? '')
    )

  it('lists the eligible workspaces your apps use first, under Recent', () => {
    render(
      <DeploymentCreateForm
        wsResult={{
          ok: true,
          workspaces: [ws('a', 'Analytics'), ws('d', 'Development'), ws('f', 'Finance'), ws('s', 'Sales'), ws('o', 'Old', false)]
        }}
        loadingWs={false}
        onReload={vi.fn()}
        onSubmit={vi.fn()}
        recentWorkspaces={['s', 'o', 'gone', 'development']}
      />
    )
    expect(listed()).toEqual(['# Recent', 'Sales', 'Development', '# Other workspaces', 'Analytics', 'Finance'])
  })

  it('lists at most five, and search narrows both groups', () => {
    const workspaces = 'ABCDEFGHIJKL'.split('').map((c, i) => ws(`w${i}`, `Workspace ${c}`))
    render(
      <DeploymentCreateForm
        wsResult={{ ok: true, workspaces }}
        loadingWs={false}
        onReload={vi.fn()}
        onSubmit={vi.fn()}
        recentWorkspaces={['w11', 'w10', 'w9', 'w8', 'w7', 'w6']}
      />
    )
    expect(listed().slice(0, 7)).toEqual([
      '# Recent', 'Workspace L', 'Workspace K', 'Workspace J', 'Workspace I', 'Workspace H', '# Other workspaces'
    ])

    const search = screen.getByPlaceholderText('Search 12 workspaces…')
    fireEvent.change(search, { target: { value: 'workspace l' } })
    expect(listed()).toEqual(['# Recent', 'Workspace L'])
    fireEvent.change(search, { target: { value: 'workspace g' } })
    expect(listed()).toEqual(['Workspace G'])
  })
})

describe('DeploymentCreateForm workspaces Fabric turned apps down in', () => {
  const ws = (
    id: string,
    displayName: string,
    region?: string,
    capacityId?: string
  ): FabricWorkspace => ({
    id,
    displayName,
    region,
    capacityId,
    capacityKind: 'fabric',
    sku: 'F2',
    eligible: true
  })
  const workspaces: FabricWorkspacesResult = {
    ok: true,
    workspaces: [
      ws('w1', 'Analytics', 'UK South', 'cap-a'),
      ws('w2', 'Finance', 'West Europe', 'cap-b'),
      ws('w3', 'Sales', 'UK South', 'cap-c')
    ]
  }
  const sales = { id: 'w3', name: 'Sales', region: 'UK South', capacityId: 'cap-c' }

  const rows = (): string[] =>
    [...screen.getByRole('listbox').querySelectorAll('.ws-item')].map(
      (row) =>
        `${row.querySelector('.ws-item-name')?.textContent} | ${row.querySelector('.ws-item-sub')?.textContent}`
    )

  it('marks workspaces in the region Fabric turned down, lists them last, and links the region list', () => {
    render(
      <DeploymentCreateForm
        wsResult={workspaces}
        loadingWs={false}
        onReload={vi.fn()}
        onSubmit={vi.fn()}
        refused={[sales]}
      />
    )
    expect(rows()).toEqual([
      'Finance | West Europe',
      'Analytics | UK South · Fabric apps unavailable',
      'Sales | UK South · Fabric apps unavailable'
    ])
    const note = screen.getByRole('note')
    expect(note.textContent).toContain(
      'Fabric apps weren’t available in UK South, so workspaces there are marked. Choose one on a capacity in another region.'
    )
    fireEvent.click(within(note).getByRole('button', { name: 'Region availability' }))
    expect(window.api.openExternal).toHaveBeenCalledWith(
      'https://learn.microsoft.com/fabric/admin/region-availability'
    )
  })

  it('offers Publish anyway for one, and Publish elsewhere', () => {
    const onSubmit = vi.fn()
    render(
      <DeploymentCreateForm
        wsResult={workspaces}
        loadingWs={false}
        onReload={vi.fn()}
        onSubmit={onSubmit}
        refused={[sales]}
      />
    )
    const publish = screen.getByRole('button', { name: 'Publish' }) as HTMLButtonElement
    fireEvent.click(screen.getByText('Analytics'))
    expect(screen.getByRole('alert').textContent).toBe(
      'Fabric apps weren’t available in UK South when you published earlier, so publishing here will likely fail.'
    )
    expect(publish.textContent).toBe('Publish anyway')
    expect(publish.className).toContain('btn--caution')
    fireEvent.keyDown(screen.getByPlaceholderText('e.g. Production'), { key: 'Enter' })
    expect(onSubmit).not.toHaveBeenCalled()
    fireEvent.click(publish)
    expect(onSubmit).toHaveBeenCalledWith('Analytics', 'w1', undefined)

    fireEvent.click(screen.getByText('Finance'))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(publish.textContent).toBe('Publish')
    expect(publish.className).toContain('btn--primary')
    fireEvent.click(publish)
    expect(onSubmit).toHaveBeenLastCalledWith('Finance', 'w2', undefined)
  })

  it('suggests the Fabric admin once more than one region turned apps down', () => {
    render(
      <DeploymentCreateForm
        wsResult={workspaces}
        loadingWs={false}
        onReload={vi.fn()}
        onSubmit={vi.fn()}
        refused={[sales, { id: 'w2', region: 'West Europe' }]}
      />
    )
    expect(screen.getByRole('note').textContent).toContain(
      'Fabric apps weren’t available in UK South or West Europe, so workspaces there are marked. If no region works, your Fabric admin may need to turn on Fabric Apps.'
    )
  })

  it('lists capacities in that region last when creating a workspace, and picks another', async () => {
    vi.mocked(window.api.fabric.listCapacities).mockResolvedValueOnce({
      ok: true,
      capacities: [
        {
          id: 'cap-c',
          displayName: 'UK capacity',
          sku: 'F4',
          region: 'UK South',
          kind: 'fabric',
          eligible: true
        },
        {
          id: 'cap-b',
          displayName: 'EU capacity',
          sku: 'F2',
          region: 'West Europe',
          kind: 'fabric',
          eligible: true
        }
      ]
    })
    render(
      <DeploymentCreateForm
        wsResult={workspaces}
        loadingWs={false}
        onReload={vi.fn()}
        onSubmit={vi.fn()}
        refused={[sales]}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: '+ New workspace' }))
    const options = (await screen.findAllByRole('option')).map((o) => o.textContent)
    expect(options).toEqual([
      'EU capacity · F2 · West Europe',
      'UK capacity · F4 · UK South · Fabric apps unavailable'
    ])
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('cap-b')
  })
})

describe('DeploymentCreateForm Pro workspaces', () => {
  const listed = (rayfin: string, ready: boolean): FabricWorkspacesResult => ({
    ok: true,
    proWorkspaces: { ready, needs: '2.1.0', rayfin },
    workspaces: [
      { id: 'w1', displayName: 'Finance', capacityKind: 'fabric', sku: 'F2', eligible: true },
      {
        id: 'w2',
        displayName: 'Team space',
        type: 'Workspace',
        capacityKind: 'pro',
        eligible: ready
      },
      {
        id: 'w3',
        displayName: 'My workspace',
        type: 'Personal',
        capacityKind: 'none',
        eligible: false
      }
    ]
  })
  const workspaces = listed('2.1.0', true)

  it('lists Pro workspaces with the eligible ones, and says why My workspace isn’t one', () => {
    const onSubmit = vi.fn()
    render(
      <DeploymentCreateForm
        wsResult={workspaces}
        loadingWs={false}
        onReload={vi.fn()}
        onSubmit={onSubmit}
      />
    )
    expect(screen.queryByRole('note')).toBeNull()
    const pro = within(screen.getByRole('listbox')).getByText('Team space').closest('button')
    expect(pro?.querySelector('.ws-sku')?.textContent).toBe('Pro')
    fireEvent.click(pro as HTMLButtonElement)
    fireEvent.click(screen.getByRole('button', { name: 'Publish' }))
    expect(onSubmit).toHaveBeenCalledWith('Team space', 'w2', undefined)

    fireEvent.click(screen.getByRole('button', { name: /Not eligible/ }))
    expect(screen.getByText('My workspace').closest('button')?.title).toBe(
      'My workspace needs a Fabric/Premium capacity; it isn’t offered as a Pro workspace'
    )
  })

  it('offers no capacity after the capacities for a new workspace, and creates a Pro workspace', async () => {
    vi.mocked(window.api.fabric.listCapacities).mockResolvedValueOnce({
      ok: true,
      capacities: [
        { id: 'cap1', displayName: 'Capacity One', sku: 'F2', kind: 'fabric', eligible: true }
      ]
    })
    render(
      <DeploymentCreateForm
        wsResult={workspaces}
        loadingWs={false}
        onReload={vi.fn()}
        onSubmit={vi.fn()}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: '+ New workspace' }))
    const options = (await screen.findAllByRole('option')).map((o) => o.textContent)
    expect(options).toEqual(['Capacity One · F2', 'No capacity (Pro workspace)'])
    const capacity = screen.getByRole('combobox') as HTMLSelectElement
    expect(capacity.value).toBe('cap1')
    fireEvent.change(capacity, { target: { value: 'pro' } })
    fireEvent.change(screen.getByPlaceholderText('New workspace name'), {
      target: { value: 'Drafts' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Create workspace' }))
    await waitFor(() =>
      expect(window.api.fabric.createWorkspace).toHaveBeenCalledWith('Drafts', '')
    )
  })

  it.each([
    { title: 'No workspaces found', available: [] },
    {
      title: 'No eligible workspaces',
      available: workspaces.workspaces?.filter((w) => !w.eligible)
    }
  ])('offers a Pro workspace without buying capacity: $title', async ({ title, available }) => {
    render(
      <DeploymentCreateForm
        wsResult={{ ...workspaces, workspaces: available }}
        loadingWs={false}
        onReload={vi.fn()}
        onSubmit={vi.fn()}
      />
    )
    expect(screen.getByText(title)).toBeTruthy()
    expect(
      screen.getByText(/select \+ New workspace, then No capacity \(Pro workspace\)/)
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '+ New workspace' }))
    expect(((await screen.findByRole('combobox')) as HTMLSelectElement).value).toBe('pro')
    expect(screen.queryByText('No eligible capacities available.')).toBeNull()
  })

  it('keeps Pro workspaces from an app on an earlier Rayfin, and says why', async () => {
    render(
      <DeploymentCreateForm
        wsResult={listed('2.0.1', false)}
        loadingWs={false}
        onReload={vi.fn()}
        onSubmit={vi.fn()}
      />
    )
    expect(screen.getByRole('note').textContent).toContain(
      'Pro workspaces need Rayfin 2.1.0 or later, and this app is on Rayfin 2.0.1. Update its Rayfin version to publish to one.'
    )
    expect(within(screen.getByRole('listbox')).queryByText('Team space')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Not eligible/ }))
    const pro = screen.getByText('Team space').closest('button') as HTMLButtonElement
    expect(pro.disabled).toBe(true)
    expect(pro.title).toBe('Pro workspaces need Rayfin 2.1.0 or later')
    expect(pro.querySelector('.ws-sku')?.textContent).toBe('Pro')

    fireEvent.click(screen.getByRole('button', { name: '+ New workspace' }))
    expect(await screen.findByText('No eligible capacities available.')).toBeTruthy()
    expect(screen.queryByRole('option', { name: 'No capacity (Pro workspace)' })).toBeNull()
  })

  /** The workspaces listed for an app on Rayfin 2.1.0 that uses what Pro workspaces don't support. */
  const using = (...unsupported: ProUnsupported[]): FabricWorkspacesResult => ({
    ...workspaces,
    proWorkspaces: { ready: true, needs: '2.1.0', rayfin: '2.1.0', unsupported }
  })

  it('warns that publishing to a Pro workspace will likely fail for what the app uses, and offers Publish anyway', () => {
    const onSubmit = vi.fn()
    render(
      <DeploymentCreateForm
        wsResult={using('storage', 'functions', 'mssql')}
        loadingWs={false}
        onReload={vi.fn()}
        onSubmit={onSubmit}
      />
    )
    const publish = screen.getByRole('button', { name: 'Publish' }) as HTMLButtonElement
    fireEvent.click(screen.getByText('Finance'))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(publish.textContent).toBe('Publish')

    fireEvent.click(screen.getByText('Team space'))
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain(
      'Pro workspaces don’t support what this app uses, so publishing to one will likely fail:'
    )
    expect(
      within(alert)
        .getAllByRole('listitem')
        .map((li) => li.textContent)
    ).toEqual(['File storage', 'Functions', 'MSSQL data · Pro workspaces need PostgreSQL'])
    expect([...alert.querySelectorAll('strong')].map((b) => b.textContent)).toEqual([
      'File storage',
      'Functions',
      'MSSQL data'
    ])
    expect(publish.textContent).toBe('Publish anyway')
    expect(publish.className).toContain('btn--caution')
    fireEvent.click(publish)
    expect(onSubmit).toHaveBeenCalledWith('Team space', 'w2', undefined)
  })

  it('warns when you choose no capacity for a new workspace', async () => {
    vi.mocked(window.api.fabric.listCapacities).mockResolvedValueOnce({
      ok: true,
      capacities: [
        { id: 'cap1', displayName: 'Capacity One', sku: 'F2', kind: 'fabric', eligible: true }
      ]
    })
    render(
      <DeploymentCreateForm
        wsResult={using('storage')}
        loadingWs={false}
        onReload={vi.fn()}
        onSubmit={vi.fn()}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: '+ New workspace' }))
    const capacity = (await screen.findByRole('combobox')) as HTMLSelectElement
    expect(screen.queryByRole('note')).toBeNull()
    fireEvent.change(capacity, { target: { value: 'pro' } })
    const note = screen.getByRole('note')
    expect(note.textContent).toContain('so publishing to one will likely fail:')
    expect(
      within(note)
        .getAllByRole('listitem')
        .map((li) => li.textContent)
    ).toEqual(['File storage'])
    fireEvent.change(capacity, { target: { value: 'cap1' } })
    expect(screen.queryByRole('note')).toBeNull()
  })
})
