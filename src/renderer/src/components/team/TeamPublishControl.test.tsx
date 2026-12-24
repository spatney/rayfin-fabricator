import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { StudioProject, TeamSessionStatus } from '@shared/ipc'
import { project, runOf } from '../../../test/pipelines'
import { OverlayProvider } from '../../overlay'
import type { PipelineControl } from '../pipelines/Pipelines'
import TeamPublishControl from './TeamPublishControl'

afterEach(cleanup)

const team = { ...project, team: { workspaceId: 'ops', folder: 'expenses' } } as StudioProject
const status = { unpublished: 2, branch: 'ana/expenses' } as TeamSessionStatus

function show(pipelines?: Partial<PipelineControl>) {
  const handlers = {
    onPublish: vi.fn(),
    onUpdate: vi.fn(),
    onCombine: vi.fn(),
    onDiscard: vi.fn(),
    onViewLogs: vi.fn(),
    onRefresh: vi.fn()
  }
  render(
    <OverlayProvider>
      <TeamPublishControl
        project={team}
        status={status}
        syncing={false}
        pipelines={pipelines as PipelineControl | undefined}
        {...handlers}
      />
    </OverlayProvider>
  )
  return handlers
}

it('offers a publish with review next to the team’s own, once those steps are on', () => {
  const open = vi.fn()
  const { onPublish } = show({ open })
  fireEvent.click(screen.getByRole('button', { name: /2/, expanded: false }))
  fireEvent.click(screen.getByRole('button', { name: 'Publish with review…' }))
  expect(open).toHaveBeenCalledWith('bridge')
  fireEvent.click(screen.getByRole('button', { name: 'Publish' }))
  expect(onPublish).toHaveBeenCalledOnce()
  cleanup()
  show()
  fireEvent.click(screen.getByRole('button', { name: /2/, expanded: false }))
  expect(screen.queryByRole('button', { name: 'Publish with review…' })).toBeNull()
})

it('leads to the run that’s under way instead of publishing next to it', () => {
  const run = runOf('waiting', [{ status: 'waiting', phase: 'approval' }])
  const open = vi.fn()
  const publish = {
    label: '1/3 · Waiting for a teammate’s approval',
    title: 'Release',
    run: vi.fn()
  }
  const { onPublish } = show({ open, run, publish })
  fireEvent.click(screen.getByRole('button', { name: publish.label }))
  expect(open).toHaveBeenCalledWith({ run })
  expect(onPublish).not.toHaveBeenCalled()
})
