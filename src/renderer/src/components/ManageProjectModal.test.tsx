import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { OverlayProvider } from '../overlay'
import ManageProjectModal from './ManageProjectModal'
import { makeProject } from '../../test/harness'

function baseProps(): ComponentProps<typeof ManageProjectModal> {
  return {
    project: makeProject('p1', { name: 'Sales' }),
    onRename: vi.fn(() => Promise.resolve(null)),
    onRemoveFromList: vi.fn(),
    onReviewRemoval: vi.fn(),
    onClose: vi.fn()
  }
}

function renderModal(props: ComponentProps<typeof ManageProjectModal>): void {
  render(
    <OverlayProvider>
      <ManageProjectModal {...props} />
    </OverlayProvider>
  )
}

afterEach(() => cleanup())

describe('ManageProjectModal', () => {
  it('saves a trimmed name and closes after the rename succeeds', async () => {
    const props = baseProps()
    renderModal(props)

    fireEvent.change(screen.getByLabelText('Project name'), { target: { value: '  Revenue  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(props.onRename).toHaveBeenCalledWith(props.project, 'Revenue'))
    expect(props.onClose).toHaveBeenCalledTimes(1)
  })

  it('surfaces a rename failure instead of closing the management flow', async () => {
    const props = baseProps()
    props.onRename = vi.fn(() => Promise.resolve('That name is unavailable.'))
    renderModal(props)

    fireEvent.change(screen.getByLabelText('Project name'), { target: { value: 'Revenue' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect((await screen.findByRole('alert')).textContent).toContain('That name is unavailable.')
    expect(props.onClose).not.toHaveBeenCalled()
  })

  it('explains that recents cleanup leaves files alone and delegates only that action', () => {
    const props = baseProps()
    renderModal(props)

    expect(
      screen.getByText('Hide from your recent list. Files and the Fabric app stay intact.')
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Remove from recent projects' }))

    expect(props.onClose).toHaveBeenCalledTimes(1)
    expect(props.onRemoveFromList).toHaveBeenCalledWith(props.project)
    expect(props.onReviewRemoval).not.toHaveBeenCalled()
  })

  it('says removal trashes the folder and offers the published app before opening that flow', () => {
    const props = baseProps()
    renderModal(props)

    expect(screen.getByText('Trash the folder, and optionally its published app.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Review options' }))

    expect(props.onClose).toHaveBeenCalledTimes(1)
    expect(props.onReviewRemoval).toHaveBeenCalledWith(props.project)
    expect(props.onRemoveFromList).not.toHaveBeenCalled()
  })

  it('does not imply that an unpublished project has Fabric cleanup to perform', () => {
    const props = baseProps()
    props.project = makeProject('p1', { lastDeploy: undefined })
    renderModal(props)

    expect(screen.getByText('Trash the folder. No Fabric app is changed.')).toBeTruthy()
    expect(screen.getByText('Hide from your recent list. Files stay intact.')).toBeTruthy()
    expect(screen.queryByText(/published app/i)).toBeNull()
  })

  it('only offers to forget a project whose folder is gone', () => {
    const props = baseProps()
    props.project = makeProject('p1', { missing: true })
    props.onExport = vi.fn()
    renderModal(props)

    expect(screen.getByText(/can’t find this project on this computer/)).toBeTruthy()
    expect(screen.getByText('Missing').className).toContain('home-project-status--missing')
    expect(screen.getByRole('button', { name: 'Remove from recent projects' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Review options' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Export' })).toBeNull()
  })

  it('opens Export project for a local project', () => {
    const props = baseProps()
    props.onExport = vi.fn()
    renderModal(props)

    expect(screen.getByText('Save a copy someone else can import into Fabricator.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Export' }))

    expect(props.onClose).toHaveBeenCalledTimes(1)
    expect(props.onExport).toHaveBeenCalledWith(props.project)
  })

  it('leaves a team app to its team workspace instead of an export', () => {
    const props = baseProps()
    props.onExport = vi.fn()
    props.project = makeProject('p1', {
      team: { workspaceId: 'w1', folder: 'sales', worktree: 'C:/team/sales' }
    })
    renderModal(props)

    expect(screen.queryByRole('button', { name: 'Export' })).toBeNull()
  })

  it('shows Missing beside the name and points the project at a chosen folder', async () => {
    const props = baseProps()
    props.project = makeProject('p1', {
      name: 'lab2-mike2',
      path: 'C:\\old\\lab2-mike2',
      missing: true
    })
    props.onChangeFolder = vi.fn(() => Promise.resolve(null))
    const view = render(
      <OverlayProvider>
        <ManageProjectModal {...props} />
      </OverlayProvider>
    )

    expect(screen.getByText('Missing').className).toContain('home-project-status--missing')
    expect(screen.getByRole('button', { name: 'Locate folder' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Change folder location' }))

    await waitFor(() => expect(props.onChangeFolder).toHaveBeenCalledWith(props.project))
    expect(props.onClose).not.toHaveBeenCalled()

    const found = makeProject('p1', {
      name: 'lab2-mike2',
      path: 'C:\\Projects\\lab2-mike2',
      missing: false
    })
    view.rerender(
      <OverlayProvider>
        <ManageProjectModal {...props} project={found} />
      </OverlayProvider>
    )
    expect(screen.queryByText('Missing')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Locate folder' })).toBeNull()
    expect(screen.getByText('C:\\Projects\\lab2-mike2')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Change folder location' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Remove from recent projects' })).toBeTruthy()
  })

  it('shows a folder error and leaves rename and remove available', async () => {
    const props = baseProps()
    props.project = makeProject('p1', { name: 'lab2-mike2', missing: true })
    props.onChangeFolder = vi.fn(() =>
      Promise.resolve('That folder is not a Rayfin project (no rayfin/rayfin.yml).')
    )
    renderModal(props)

    fireEvent.click(screen.getByRole('button', { name: 'Locate folder' }))

    expect((await screen.findByRole('alert')).textContent).toContain(
      'That folder is not a Rayfin project (no rayfin/rayfin.yml).'
    )
    expect(props.onClose).not.toHaveBeenCalled()
    expect(screen.getByText('Missing')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Review options' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Remove from recent projects' }))
    expect(props.onRemoveFromList).toHaveBeenCalledWith(props.project)
    expect(props.onReviewRemoval).not.toHaveBeenCalled()
  })

  it('still renames a missing project', async () => {
    const props = baseProps()
    props.project = makeProject('p1', { name: 'lab2-mike2', missing: true })
    props.onChangeFolder = vi.fn(() => Promise.resolve(null))
    renderModal(props)

    fireEvent.change(screen.getByLabelText('Project name'), { target: { value: 'Notes' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(props.onRename).toHaveBeenCalledWith(props.project, 'Notes'))
    expect(props.onClose).toHaveBeenCalledTimes(1)
    expect(props.onChangeFolder).not.toHaveBeenCalled()
  })

  it('offers the folder control for a project that is still on disk, and not for a team app', () => {
    const props = baseProps()
    props.onChangeFolder = vi.fn(() => Promise.resolve(null))
    const view = render(
      <OverlayProvider>
        <ManageProjectModal {...props} />
      </OverlayProvider>
    )
    expect(screen.getByRole('button', { name: 'Change folder location' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Locate folder' })).toBeNull()
    expect(screen.queryByText('Missing')).toBeNull()

    view.rerender(
      <OverlayProvider>
        <ManageProjectModal
          {...props}
          project={makeProject('p1', {
            team: { workspaceId: 'w1', folder: 'sales', worktree: 'C:/team/sales' }
          })}
        />
      </OverlayProvider>
    )
    expect(screen.queryByRole('button', { name: 'Change folder location' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Locate folder' })).toBeNull()
  })
})
