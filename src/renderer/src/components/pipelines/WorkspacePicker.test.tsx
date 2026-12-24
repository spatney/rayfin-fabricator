import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { FabricWorkspacesResult } from '@shared/ipc'
import { catalog, click, project, setup, workspaceId } from '../../../test/pipelines'
import { ToastProvider } from '../../toast'
import { WorkspacePicker } from './WorkspacePicker'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function pick() {
  const { pipelines } = setup()
  const signIn = vi.fn().mockResolvedValue({ ok: true })
  Object.assign(window.api, { auth: { loginRayfin: signIn } })
  const props = { add: vi.fn(), close: vi.fn(), onSignedIn: vi.fn().mockResolvedValue(undefined) }
  const show = (): void =>
    void render(
      <WorkspacePicker
        projectId={project.id}
        request={{ targets: [], add: props.add }}
        catalog={catalog}
        saved={[]}
        close={props.close}
        onSignedIn={props.onSignedIn}
      />
    )
  return { pipelines, signIn, show, ...props }
}

describe('Choosing a workspace', () => {
  it('lists the workspaces once you’ve signed in', async () => {
    const { pipelines, onSignedIn, show } = pick()
    pipelines.workspaces.mockResolvedValueOnce({ ok: false, needsLogin: true })
    show()
    await click('Sign in to Fabric')
    expect(await screen.findByRole('button', { name: /Contoso East/ })).toBeTruthy()
    expect(onSignedIn).toHaveBeenCalledOnce()
    expect(pipelines.workspaces).toHaveBeenCalledTimes(2)
  })

  it('tries again where it stopped', async () => {
    const { pipelines, show } = pick()
    pipelines.workspaces.mockRejectedValueOnce('Fabric is busy')
    pipelines.workspaceApps.mockRejectedValueOnce('Fabric is still busy')
    show()
    expect((await screen.findByRole('alert')).textContent).toBe('Fabric is busy')
    await click('Try again')
    await click(/Contoso East/)
    expect((await screen.findByRole('alert')).textContent).toBe('Fabric is still busy')
    await click('Try again')
    expect(await screen.findByLabelText('New app name')).toBeTruthy()
    expect(pipelines.workspaceApps).toHaveBeenCalledTimes(2)
    expect(pipelines.workspaces).toHaveBeenCalledTimes(2)
  })

  it('leaves out Pro workspaces this app can’t use', async () => {
    const { pipelines, show } = pick()
    const list: FabricWorkspacesResult = {
      ok: true,
      workspaces: [{ id: workspaceId, displayName: 'Team', capacityKind: 'pro', eligible: true }],
      proWorkspaces: { minimum: '2.1.0', cli: '2.1.0', unsupported: ['functions'] }
    } as unknown as FabricWorkspacesResult
    pipelines.workspaces.mockResolvedValue(list)
    show()
    expect((await screen.findByRole('button', { name: /^Team/ })).hasAttribute('disabled')).toBe(
      true
    )
  })
})

describe('Publish with', () => {
  it('says when a choice couldn’t be saved', async () => {
    const { Harness, pipelines } = setup()
    pipelines.select.mockRejectedValue('pipeline:stale')
    render(<Harness />, { wrapper: ToastProvider })
    await click(/^Published app:/)
    fireEvent.click(await screen.findByRole('radio', { name: /Publish with review/ }))
    expect(await screen.findByText(/Refresh and review it again/)).toBeTruthy()
  })
})

describe('Drafting a pipeline', () => {
  it('brings the request back when you go back from an answer', async () => {
    const { Harness, pipelines } = setup()
    pipelines.draft.mockResolvedValue({ kind: 'question', question: 'Which app?', pick: 'target' })
    render(<Harness />)
    await click(/^Published app:/)
    await click('New pipeline…')
    const input = await screen.findByRole('textbox', { name: 'How do you want to publish?' })
    fireEvent.change(input, { target: { value: 'Update the pilot' } })
    await click('Draft with Copilot')
    await screen.findByText('Which app?')
    await click('Back')
    await waitFor(() => expect(screen.getByDisplayValue('Update the pilot')).toBeTruthy())
  })

  it('offers steps on GitHub and Azure DevOps only while they’re on', async () => {
    const { Harness, pipelines } = setup(false, { providers: false })
    pipelines.catalog.mockResolvedValue({ ...catalog, providers: false })
    render(<Harness />)
    await click(/^Published app:/)
    await click('New pipeline…')
    expect(await screen.findByRole('checkbox', { name: /Production/ })).toBeTruthy()
    for (const example of [/teammate’s approval/, /Follow GitHub Actions/, /Azure DevOps/])
      expect(screen.queryByRole('button', { name: example })).toBeNull()
    await click('Available in this project')
    expect(screen.queryByText('GitHub Actions')).toBeNull()
    await click('Build manually')
    const kinds = within(document.querySelector<HTMLElement>('.pipe-fields')!)
    expect(kinds.getAllByRole('button')).toHaveLength(3)
    expect(kinds.queryByRole('button', { name: 'Review a pull request' })).toBeNull()
    await click(/^Publish with review/)
    expect((await screen.findByText(/^This pipeline has steps on GitHub/)).textContent).toContain(
      'Settings → Experiments'
    )
    expect(screen.getByRole('button', { name: 'Review run' }).hasAttribute('disabled')).toBe(true)
  })
})
