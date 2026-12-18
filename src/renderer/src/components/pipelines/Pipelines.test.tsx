import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { JSX } from 'react'
import type { StudioProject } from '@shared/ipc'
import type {
  PipelineCatalog,
  PipelineDraft,
  PipelineIndex,
  PipelineReview,
  PipelineRun,
  PipelinesApi,
  PublishPipeline,
  SavedPipeline
} from '@shared/pipelines'
import { OverlayProvider } from '../../overlay'
import { ToastProvider } from '../../toast'
import DeploymentsControl from '../DeploymentsControl'
import { usePipelines } from './Pipelines'
import { withReview } from './model'
import { runProgress } from './progress'

const project: StudioProject = {
  id: 'app',
  name: 'Expenses',
  path: 'C:\\projects\\expenses',
  addedAt: '2026-01-01',
  workspace: 'lab',
  workspaceName: 'Lab',
  lastDeploy: { url: 'https://lab.example.test', status: 'success' }
}
const catalog: PipelineCatalog = {
  targets: ['Lab', 'Europe', 'Production'].map((name, i) => ({
    workspaceId: `00000000-0000-0000-0000-00000000000${i + 1}`,
    itemId: `10000000-0000-0000-0000-00000000000${i + 1}`,
    workspace: `Finance ${name}`,
    name,
    active: i === 0,
    changes: i + 2
  })),
  branch: 'receipts',
  repo: 'contoso/expenses',
  scripts: ['check'],
  workflows: ['release.yml'],
  parameters: ['REGION'],
  connectors: ['sales']
}
const reviewed: PipelineReview = {
  ticket: 'reviewed-once',
  account: 'Developer · Contoso',
  scripts: {},
  source: {
    revision: 'd51a3cb',
    digest: 'content',
    folder: '',
    branch: 'receipts',
    repo: 'contoso/expenses',
    dirty: false
  }
}
const workspaceId = '44444444-4444-4444-8444-444444444444'
const itemId = '55555555-5555-4555-8555-555555555555'
function setup(protectedApp = false) {
  const route = withReview({ base: 'main', folder: 'expenses', requireApproval: true })
  const last = route.steps[1]
  if (last.kind === 'workflow') {
    const { workspaceId, itemId } = catalog.targets[2]
    last.destination = { workspaceId, itemId }
  }
  let index: PipelineIndex = {
    saved: [{ scope: 'shared', plan: route }],
    activeRoute: protectedApp ? route.id : undefined,
    revision: 'original',
    runs: []
  }
  let checked: PublishPipeline
  const pipelines = {
    index: vi.fn(async () => index),
    activity: vi.fn<PipelinesApi['activity']>().mockResolvedValue(null),
    catalog: vi.fn(async () => catalog),
    workspaces: vi.fn<PipelinesApi['workspaces']>().mockResolvedValue({
      ok: true,
      workspaces: [
        {
          id: workspaceId,
          displayName: 'Contoso East',
          region: 'East US',
          capacityKind: 'fabric',
          sku: 'F2',
          eligible: true
        },
        {
          id: catalog.targets[2].workspaceId,
          displayName: 'Protected',
          capacityKind: 'fabric',
          eligible: true
        },
        { id: 'personal', displayName: 'My workspace', capacityKind: 'none', eligible: false }
      ]
    }),
    workspaceApps: vi.fn<PipelinesApi['workspaceApps']>().mockResolvedValue([]),
    select: vi.fn<PipelinesApi['select']>(async (_id, selectedId) => {
      index = { ...index, selectedId: selectedId ?? undefined }
      return index
    }),
    draft: vi.fn<PipelinesApi['draft']>(),
    cancelDraft: vi.fn<PipelinesApi['cancelDraft']>().mockResolvedValue(undefined),
    save: vi.fn(async (_id: string, entry: SavedPipeline) => {
      index = { ...index, saved: [...index.saved, entry], revision: 'changed' }
      return index
    }),
    review: vi.fn<PipelinesApi['review']>(async (_id: string, plan: PublishPipeline) => {
      checked = plan
      return plan.steps.some((s) => s.kind === 'script')
        ? { ...reviewed, scripts: { check: 'node check.js' } }
        : reviewed
    }),
    start: vi.fn<PipelinesApi['start']>(async () => {
      const run: PipelineRun = {
        id: 'one',
        plan: checked,
        source: reviewed.source,
        startedAt: '2026-01-01',
        updatedAt: 'now',
        status: 'failed',
        tasks: [
          { step: 0, target: 0, attempts: 1, status: 'succeeded' },
          { step: 0, target: 1, attempts: 1, status: 'failed', detail: 'pipeline:publishFailed' }
        ]
      }
      index = { ...index, runs: [run] }
      return run
    }),
    action: vi.fn(async () => {
      const run: PipelineRun = {
        ...index.runs[0],
        status: 'succeeded',
        tasks: index.runs[0].tasks.map((task) => ({ ...task, status: 'succeeded' }))
      }
      index = { ...index, runs: [run] }
      return run
    })
  }
  const direct = vi.fn()
  const switchApp = vi.fn()
  vi.stubGlobal('api', {
    pipelines,
    deploy: { list: vi.fn().mockResolvedValue(catalog.targets) },
    fabric: {
      projectSemanticModels: vi.fn().mockResolvedValue([]),
      listWorkspaces: vi.fn().mockResolvedValue({ ok: true, workspaces: [] })
    }
  })
  function Harness({ enabled }: { enabled: boolean }): JSX.Element {
    const { control, dialog } = usePipelines(enabled ? project : null, vi.fn())
    return (
      <OverlayProvider>
        <DeploymentsControl
          project={project}
          running={false}
          pipelines={control}
          onRedeploy={direct}
          onCreate={vi.fn()}
          onChanged={vi.fn()}
          onSwitch={switchApp}
        />
        {dialog}
      </OverlayProvider>
    )
  }
  return { pipelines, direct, switchApp, Harness }
}
const click = async (name: string | RegExp): Promise<void> => {
  fireEvent.click(await screen.findByRole('button', { name }))
}
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Publish pipelines', () => {
  it('shows each preflight check before review and again while starting without reusing consent', async () => {
    const { Harness, pipelines } = setup(true)
    let finish!: () => void
    pipelines.review.mockImplementationOnce(async (_project, _plan, _fromPublish, check) => {
      check({ phase: 'github' })
      await new Promise<void>((resolve) => {
        finish = resolve
      })
      return reviewed
    })
    pipelines.start.mockImplementationOnce(
      async (_project, _ticket, _allow, _replacements, check) => {
        check({ phase: 'source' })
        await new Promise<void>((resolve) => {
          finish = resolve
        })
        throw 'pipeline:stale'
      }
    )
    render(<Harness enabled />)
    await click('Publish with review')
    await screen.findByText('Checking the branch on GitHub')
    expect(pipelines.start).not.toHaveBeenCalled()
    await act(async () => finish())
    await click('Start pipeline')
    const start = await screen.findByRole('button', { name: 'Checking project files' })
    expect(start.hasAttribute('disabled')).toBe(true)
    await act(async () => finish())
    expect((await screen.findByRole('alert')).textContent).toContain('review it again')
    expect(pipelines.start).toHaveBeenCalledOnce()
  })

  it('keeps the active destination and its live output in sync without counting CLI progress as success', async () => {
    const { Harness, pipelines } = setup()
    const targets = catalog.targets.slice(0, 2)
    const run: PipelineRun = {
      id: 'regional',
      plan: {
        id: 'deploy',
        name: 'Regional release',
        steps: [
          { kind: 'publish', name: 'Publish', targets, finishStep: true },
          { kind: 'pause', name: 'Check results', message: 'Verify the total.' }
        ]
      },
      source: reviewed.source,
      destinations: targets.map((d) => ({ ...d, operation: 'update' })),
      startedAt: new Date().toISOString(),
      updatedAt: 'first-attempt',
      status: 'running',
      tasks: [
        { step: 0, target: 0, attempts: 1, status: 'succeeded' },
        { step: 0, target: 1, attempts: 1, status: 'running', phase: 'copy' },
        { step: 1, attempts: 0, status: 'queued' }
      ]
    }
    const index = { saved: [], revision: 'saved', runs: [run] }
    pipelines.index.mockResolvedValue(index)
    pipelines.activity.mockResolvedValue({ index: 1, phase: 'install', stopping: false })
    render(<Harness enabled />, { wrapper: ToastProvider })
    await click('1/2 · Installing packages')
    const dialog = within(await screen.findByRole('dialog', { name: /^Pipeline run/ }))
    expect(dialog.getByText('Step 1 of 2 · Finance Europe')).toBeTruthy()
    await click('Live output')
    expect(dialog.getByText('No output to show yet.')).toBeTruthy()
    pipelines.activity.mockResolvedValue({
      index: 1,
      phase: 'publish',
      stopping: false,
      rayfin: '[rayfin] static: Uploading assets (62%)',
      log: 'Building assets…'
    })
    await dialog.findByText('Building assets…', {}, { timeout: 3000 })
    expect(dialog.getByText('Building and uploading your app · 62%')).toBeTruthy()
    expect(dialog.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('1')
    expect(pipelines.activity).toHaveBeenCalledWith('app', 'regional', 'first-attempt')
    await click('Hide')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('button', { name: /1\/2 · Building and uploading/ })).toBeTruthy()
    pipelines.index.mockResolvedValue({
      ...index,
      runs: [
        {
          ...run,
          updatedAt: 'pause',
          status: 'paused',
          tasks: [
            run.tasks[0],
            { ...run.tasks[1], status: 'succeeded' },
            { ...run.tasks[2], status: 'paused' }
          ]
        }
      ]
    })
    pipelines.activity.mockResolvedValue(null)
    const paused = await screen.findByRole('button', { name: 'Waiting for you' }, { timeout: 3000 })
    expect(await screen.findByText('Regional release')).toBeTruthy()
    fireEvent.click(paused)
    expect(screen.getByRole('button', { name: /Verify the total/ })).toBeTruthy()
    expect(screen.queryByText('Building assets…')).toBeNull()
    expect(pipelines.start).not.toHaveBeenCalled()
    expect(pipelines.review).not.toHaveBeenCalled()
  })

  it('distinguishes provider waits, a merge and a failed attempt from a successful deployment', () => {
    const run: PipelineRun = {
      id: 'review',
      plan: withReview({ base: 'main', folder: 'expenses', requireApproval: true }),
      source: reviewed.source,
      startedAt: '2026-01-01',
      updatedAt: 'now',
      status: 'waiting',
      tasks: [
        { step: 0, attempts: 1, status: 'waiting', phase: 'approval', remoteId: 4 },
        { step: 1, attempts: 0, status: 'queued' }
      ]
    }
    expect(runProgress(run).label).toBe('Waiting for a teammate’s approval')
    run.tasks[0].phase = 'merge'
    expect(runProgress(run).label).toBe('Merge the pull request on GitHub')
    run.tasks[0].status = 'succeeded'
    run.tasks[1] = { step: 1, attempts: 1, status: 'waiting', phase: 'remoteQueued' }
    expect(runProgress(run).label).toBe('Workflow queued')
    const active = runProgress(run, { index: 1, phase: 'remoteRunning', stopping: false })
    expect(active.label).toBe('Workflow running')
    expect(active.done).toBe(1)
    run.status = 'failed'
    run.tasks[1] = { ...run.tasks[1], status: 'failed', phase: 'receipt' }
    expect(runProgress(run).label).toBe('Failed: Verifying the deployment')
  })

  it('lets the maker edit an example, answer a question and revise the preview before using a private draft', async () => {
    const { Harness, pipelines, direct } = setup()
    const { workspaceId, itemId } = catalog.targets[0]
    const plan: PublishPipeline = {
      id: 'pilot',
      name: 'Pilot release',
      steps: [
        { kind: 'publish', name: 'Pilot', targets: [{ workspaceId, itemId }], finishStep: false }
      ]
    }
    const revised: PublishPipeline = {
      ...plan,
      name: 'Checked pilot',
      steps: [{ kind: 'script', name: 'Verify', script: 'check' }, ...plan.steps]
    }
    pipelines.draft
      .mockResolvedValueOnce({ kind: 'question', question: 'Which app first?', pick: 'target' })
      .mockResolvedValueOnce({ kind: 'proposal', plan, summary: 'Update the pilot.' })
      .mockResolvedValueOnce({
        kind: 'proposal',
        plan: revised,
        summary: 'Check before publishing.'
      })
    render(<Harness enabled />)
    await click(/^Published app:/)
    await click('New pipeline…')
    await click(/Publish in stages/)
    const input = screen.getByRole('textbox', { name: 'How do you want to publish?' })
    expect(document.activeElement).toBe(input)
    expect(
      screen.getByDisplayValue(/Publish to Lab, wait for me to check it, then update Europe/)
    ).toBe(input)
    expect(screen.queryByRole('checkbox', { name: /Production/ })).toBeNull()
    expect(screen.getByRole('button', { name: /Follow GitHub Actions.*release.yml/ })).toBeTruthy()
    expect(pipelines.draft).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: 'Update one pilot.' } })
    await click('Draft with Copilot')
    await screen.findByText('Which app first?')
    expect(pipelines.draft).toHaveBeenCalledWith('app', expect.any(String), {
      request: 'Update one pilot.',
      history: []
    })
    await click('Lab (Finance Lab)')
    expect(pipelines.draft).toHaveBeenCalledOnce()
    const answers = within(screen.getByRole('group', { name: 'Which app first?' }))
    expect(answers.queryByRole('button', { name: /Production/ })).toBeNull()
    await click('Send answer')
    await screen.findByRole('heading', { name: plan.name })
    expect(pipelines.draft.mock.calls[1][2]).toEqual({
      request: 'Lab (Finance Lab)',
      history: [{ request: 'Update one pilot.', reply: 'Which app first?' }]
    })
    expect(screen.getByText('Publish to Lab (Finance Lab).')).toBeTruthy()
    expect(screen.queryByLabelText('Pipeline name')).toBeNull()
    fireEvent.change(screen.getByLabelText('What would you change?'), {
      target: { value: 'Run check first.' }
    })
    await click('Update draft')
    await screen.findByRole('heading', { name: revised.name })
    expect(pipelines.draft.mock.calls[2][2].history[1].reply).toContain(
      '1. Pilot: Publish to Lab (Finance Lab).'
    )
    expect(JSON.stringify(pipelines.draft.mock.calls[2][2])).not.toContain(workspaceId)
    expect(screen.getByText(/Run “npm run check”/)).toBeTruthy()
    await click('Use draft')
    expect(screen.getByDisplayValue('Checked pilot')).toBeTruthy()
    expect(pipelines.save).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText('Pipeline name'), { target: { value: 'Ready for Lab' } })
    await click('Save')
    await waitFor(() =>
      expect(pipelines.save).toHaveBeenCalledWith(
        'app',
        { scope: 'private', plan: { ...revised, name: 'Ready for Lab' } },
        'original'
      )
    )
    expect(pipelines.start).not.toHaveBeenCalled()
    expect(pipelines.review).not.toHaveBeenCalled()
    expect(direct).not.toHaveBeenCalled()
  })

  it('keeps the request after cancellation and ignores stale answers even during a new request', async () => {
    const { Harness, pipelines } = setup()
    let finish!: (reply: PipelineDraft) => void
    pipelines.draft
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
      .mockImplementationOnce(() => new Promise(() => {}))
    const view = render(<Harness enabled />)
    await click(/^Published app:/)
    await click('Run history')
    await click('New pipeline')
    await click(/Run a project check/)
    await click('Draft with Copilot')
    await click('Cancel')
    expect(pipelines.cancelDraft).toHaveBeenCalledWith('app', pipelines.draft.mock.calls[0][1])
    expect(screen.getByDisplayValue(/Run “check” and only publish to Lab/)).toBeTruthy()
    await click('Draft with Copilot')
    await act(async () => finish({ kind: 'question', question: 'Old answer', pick: 'text' }))
    expect(screen.queryByText('Old answer')).toBeNull()
    expect(screen.getByText('Copilot is drafting…')).toBeTruthy()
    view.rerender(<Harness enabled={false} />)
    expect(pipelines.cancelDraft).toHaveBeenLastCalledWith('app', pipelines.draft.mock.calls[1][1])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('explains unavailable examples and keeps the manual route open when drafting fails', async () => {
    const { Harness, pipelines } = setup()
    pipelines.catalog.mockResolvedValue({
      ...catalog,
      scripts: [],
      workflows: [],
      repo: undefined,
      targets: []
    })
    pipelines.draft.mockRejectedValue('pipeline:draftUnavailable')
    render(<Harness enabled />)
    await click(/^Published app:/)
    await click('New pipeline…')
    expect(await screen.findByRole('button', { name: 'Choose workspace…' })).toBeTruthy()
    expect(screen.getByText('Connect this project to its GitHub repository first.')).toBeTruthy()
    await click(/Start an Azure DevOps pipeline/)
    await click('Draft with Copilot')
    expect((await screen.findByRole('alert')).textContent).toContain('Copilot couldn’t finish')
    expect(screen.getByDisplayValue(/Run an existing Azure DevOps pipeline/)).toBeTruthy()
    await click('Build manually')
    expect(screen.getByRole('button', { name: 'Use an existing workflow' })).toBeTruthy()
    expect(pipelines.save).not.toHaveBeenCalled()
  })

  it('routes protected Publish through review without starting a PR or triggering a second production deployment', async () => {
    const { Harness, pipelines, direct } = setup(true)
    render(<Harness enabled />)
    await click('Publish with review')
    await screen.findByRole('button', { name: 'Start pipeline' })
    expect(pipelines.review.mock.calls[0][1].steps).toEqual([
      expect.objectContaining({ kind: 'review', base: 'main', requireApproval: true }),
      expect.objectContaining({
        kind: 'workflow',
        mode: 'follow',
        workflow: 'fabricator.yml',
        environment: 'production/expenses'
      })
    ])
    expect(pipelines.start).not.toHaveBeenCalled()
    expect(direct).not.toHaveBeenCalled()
  })

  it('reviews shared Azure DevOps inputs explicitly instead of executing on save', async () => {
    const { Harness, pipelines } = setup()
    render(<Harness enabled />)
    await click(/^Published app:/)
    await click('New pipeline…')
    await click('Build manually')
    expect(pipelines.draft).not.toHaveBeenCalled()
    fireEvent.change(await screen.findByRole('combobox', { name: 'Save to' }), {
      target: { value: 'shared' }
    })
    await click('Use an existing workflow')
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'azure' } })
    fireEvent.change(screen.getByLabelText('Organization'), { target: { value: 'contoso' } })
    fireEvent.change(screen.getByLabelText('Azure DevOps project'), {
      target: { value: 'Finance' }
    })
    fireEvent.change(screen.getByLabelText('Pipeline ID'), { target: { value: '42' } })
    fireEvent.change(screen.getByLabelText(/Public inputs/), {
      target: { value: 'version=$revision' }
    })
    await click('Save')
    await waitFor(() =>
      expect(pipelines.save).toHaveBeenCalledWith(
        'app',
        expect.objectContaining({
          scope: 'shared',
          plan: expect.objectContaining({
            steps: [
              expect.objectContaining({
                provider: 'azure',
                mode: 'start',
                workflow: '42',
                inputs: { version: '$revision' }
              })
            ]
          })
        }),
        'original'
      )
    )
    expect(pipelines.start).not.toHaveBeenCalled()
    expect(pipelines.review).not.toHaveBeenCalled()
  })

  it('never reads a shared plan or changes the ordinary publish action with the experiment off', async () => {
    const { Harness, pipelines, direct } = setup()
    render(<Harness enabled={false} />)
    await click(/^Published app:/)
    expect(screen.queryByRole('radiogroup', { name: 'Publish with' })).toBeNull()
    expect(screen.queryByText(/New pipeline/)).toBeNull()
    expect(pipelines.index).not.toHaveBeenCalled()
    expect(pipelines.activity).not.toHaveBeenCalled()
    expect(pipelines.catalog).not.toHaveBeenCalled()
    expect(pipelines.draft).not.toHaveBeenCalled()
    await click(/^Publish$/)
    expect(direct).toHaveBeenCalledOnce()
  })

  it('selects only direct apps, reviews once, and retries from history without switching the active app', async () => {
    const { Harness, pipelines, direct, switchApp } = setup()
    const view = render(<Harness enabled />)
    await click(/^Published app:/)
    expect(screen.queryByText(/Publish to several/)).toBeNull()
    await click('New pipeline…')
    fireEvent.click(await screen.findByRole('checkbox', { name: /Select all available/ }))
    expect(screen.getByText('Via Publish with review')).toBeTruthy()
    await click('Build manually')
    expect(screen.getByRole('checkbox', { name: /Lab/, checked: true })).toBeTruthy()
    await click('Review run')
    expect(await screen.findByText(/Developer · Contoso/)).toBeTruthy()
    expect(pipelines.start).not.toHaveBeenCalled()
    const step = pipelines.review.mock.calls[0][1].steps[0]
    expect(step.kind === 'publish' && step.targets).toEqual(
      catalog.targets.slice(0, 2).map(({ workspaceId, itemId }) => ({ workspaceId, itemId }))
    )
    await click('Start pipeline')
    expect(await screen.findByText('Rayfin couldn’t finish publishing this app.')).toBeTruthy()
    expect(pipelines.start).toHaveBeenCalledWith(
      'app',
      reviewed.ticket,
      false,
      [],
      expect.any(Function)
    )
    await click('Close')
    await click('Needs attention')
    await click('Retry failed steps')
    await waitFor(() => expect(pipelines.action).toHaveBeenCalledWith('app', 'one', 'retry', 'now'))
    expect(switchApp).not.toHaveBeenCalled()
    expect(pipelines.save).not.toHaveBeenCalled()
    expect(pipelines.select).not.toHaveBeenCalled()
    expect(direct).not.toHaveBeenCalled()
    view.rerender(<Harness enabled={false} />)
    expect(screen.queryByRole('dialog', { name: /Publish pipelines/ })).toBeNull()
  })

  it('saves explicit targets with overrides and shows the project command before allowing a script', async () => {
    const { Harness, pipelines } = setup()
    render(<Harness enabled />)
    await click(/^Published app:/)
    await click('New pipeline…')
    fireEvent.click(await screen.findByRole('checkbox', { name: /Europe/ }))
    await click('Build manually')
    fireEvent.change(screen.getByLabelText('Pipeline name'), {
      target: { value: 'Regional release' }
    })
    fireEvent.click(screen.getByText('Destination settings'))
    fireEvent.change(screen.getByLabelText('REGION'), { target: { value: 'EU' } })
    await click('Add step')
    await click('Run a project script')
    await click('Move step up')
    await click('Save')
    await waitFor(() =>
      expect(pipelines.save).toHaveBeenCalledWith(
        'app',
        expect.objectContaining({
          scope: 'private',
          plan: expect.objectContaining({
            name: 'Regional release',
            steps: [
              expect.objectContaining({ kind: 'script', script: 'check' }),
              expect.objectContaining({
                kind: 'publish',
                targets: [expect.objectContaining({ parameters: { REGION: 'EU' } })]
              })
            ]
          })
        }),
        'original'
      )
    )
    await click('Review run')
    expect(await screen.findByText('node check.js')).toBeTruthy()
    const dialog = within(screen.getByRole('dialog', { name: /Review pipeline/ }))
    const start = dialog.getByRole('button', { name: 'Start pipeline' })
    expect(start.hasAttribute('disabled')).toBe(true)
    fireEvent.click(dialog.getByRole('checkbox', { name: /Allow the listed scripts/ }))
    expect(start.hasAttribute('disabled')).toBe(false)
    expect(pipelines.start).not.toHaveBeenCalled()
  })

  it('uses the same chosen apps for Copilot and the manual editor, excluding apps already assigned to another stage', async () => {
    const { Harness, pipelines } = setup()
    render(<Harness enabled />)
    await click(/^Published app:/)
    await click('New pipeline…')
    fireEvent.click(await screen.findByRole('checkbox', { name: /Europe/ }))
    await click(/Run a project check/)
    expect(pipelines.draft).not.toHaveBeenCalled()
    pipelines.draft.mockResolvedValueOnce({
      kind: 'question',
      question: 'Which check?',
      pick: 'script'
    })
    await click('Draft with Copilot')
    await screen.findByText('Which check?')
    const { workspaceId, itemId } = catalog.targets[1]
    expect(pipelines.draft.mock.calls[0][2]).toEqual({
      targets: [{ workspaceId, itemId }],
      request: 'Run “check” and only publish to Europe if it passes.',
      history: []
    })
    await click('Build manually')
    fireEvent.click(screen.getByText('Destination settings'))
    fireEvent.change(screen.getByLabelText('REGION'), { target: { value: 'EU' } })
    fireEvent.click(screen.getByRole('checkbox', { name: /Select all available/ }))
    expect(screen.getByDisplayValue('EU')).toBeTruthy()
    fireEvent.click(screen.getByRole('checkbox', { name: /Lab/ }))
    await click('Add step')
    await click('Wait for my confirmation')
    await click('Add step')
    await click('Publish to Fabric')
    expect(screen.getByRole('checkbox', { name: /Europe/ }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(screen.getByRole('checkbox', { name: /Lab/ }))
    await click('Review run')
    await screen.findByRole('button', { name: 'Start pipeline' })
    expect(pipelines.review.mock.calls[0][1].steps).toEqual([
      expect.objectContaining({ targets: [{ workspaceId, itemId, parameters: { REGION: 'EU' } }] }),
      expect.objectContaining({ kind: 'pause' }),
      expect.objectContaining({
        targets: [expect.objectContaining({ itemId: catalog.targets[0].itemId })]
      })
    ])
    await click('Back to editor')
    expect(screen.getByRole('checkbox', { name: /Lab/, checked: true })).toBeTruthy()
    expect(screen.getByRole('checkbox', { name: /Europe/ }).hasAttribute('disabled')).toBe(true)
    expect(pipelines.start).not.toHaveBeenCalled()
  })

  it('selects a saved pipeline for Publish without changing the active app and reviews before starting', async () => {
    const { Harness, pipelines, direct, switchApp } = setup()
    render(<Harness enabled />)
    await click(/^Published app:/)
    const choice = await screen.findByRole('radio', { name: /Publish with review.*Production/ })
    fireEvent.click(choice)
    const button = await screen.findByRole('button', { name: 'Publish · Publish with review' })
    expect(pipelines.select).toHaveBeenCalledWith('app', expect.any(String), 'original')
    expect(pipelines.review).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: /^Published app:.*Lab/ })).toBeTruthy()
    fireEvent.click(button)
    await screen.findByRole('button', { name: 'Start pipeline' })
    expect(pipelines.review).toHaveBeenCalledTimes(1)
    expect(pipelines.review).toHaveBeenCalledWith(
      'app',
      expect.objectContaining({ name: 'Publish with review' }),
      true,
      expect.any(Function)
    )
    expect(pipelines.start).not.toHaveBeenCalled()
    expect(switchApp).not.toHaveBeenCalled()
    expect(direct).not.toHaveBeenCalled()
    expect(screen.queryByRole('navigation', { name: 'Publish pipelines' })).toBeNull()
    expect(pipelines.catalog).not.toHaveBeenCalled()
    await click('Edit pipeline')
    await screen.findByLabelText('Pipeline name')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Use for Publish', checked: true }))
    await screen.findByRole('button', { name: 'Publish' })
    expect(pipelines.select).toHaveBeenLastCalledWith('app', null, 'original')
    await click('Close')
    await click('Publish')
    expect(direct).toHaveBeenCalledOnce()
  })

  it('never substitutes direct publishing when a selected pipeline disappears on a different branch', async () => {
    const { Harness, pipelines, direct } = setup()
    pipelines.index.mockResolvedValue({
      selectedId: 'other-branch',
      revision: 'next',
      saved: [],
      runs: []
    })
    render(<Harness enabled />)
    await click('Publish pipelines')
    await screen.findByText(/Your selected pipeline is unavailable/)
    expect(pipelines.review).not.toHaveBeenCalled()
    expect(direct).not.toHaveBeenCalled()
    await click('Use active app')
    expect(pipelines.select).toHaveBeenCalledWith('app', null, 'next')
    expect(pipelines.start).not.toHaveBeenCalled()
  })

  it('prepares a first publish after tests and a pause, without switching or publishing while editing', async () => {
    const { Harness, pipelines, direct, switchApp } = setup()
    pipelines.catalog.mockResolvedValue({ ...catalog, targets: [], itemName: 'expenses' })
    render(<Harness enabled />)
    await click(/^Published app:/)
    await click('New pipeline…')
    await click('Build manually')
    await click('Run a project script')
    await click('Add step')
    await click('Wait for my confirmation')
    await click('Add step')
    await click('Publish to Fabric')
    expect(pipelines.workspaces).not.toHaveBeenCalled()
    await click('Choose workspace…')
    const picker = within(await screen.findByRole('dialog', { name: 'Add a destination' }))
    expect(
      (await picker.findByRole('button', { name: /Protected/ })).hasAttribute('disabled')
    ).toBe(true)
    expect(picker.getByRole('button', { name: /My workspace/ }).hasAttribute('disabled')).toBe(true)
    fireEvent.change(picker.getByLabelText('Search'), { target: { value: 'East' } })
    expect(picker.queryByText('Protected')).toBeNull()
    await click(/Contoso East/)
    expect(pipelines.workspaceApps).toHaveBeenCalledWith('app', workspaceId)
    expect(await picker.findByDisplayValue('expenses')).toBeTruthy()
    await click('Add destination')
    expect(screen.getByText('Create “expenses”')).toBeTruthy()
    fireEvent.click(screen.getByText('Destination settings'))
    fireEvent.change(screen.getByLabelText('REGION'), { target: { value: 'East' } })
    await click('Save')
    await waitFor(() => expect(pipelines.save).toHaveBeenCalledOnce())
    const plan = pipelines.save.mock.calls[0][1].plan
    expect(plan.steps).toEqual([
      expect.objectContaining({ kind: 'script' }),
      expect.objectContaining({ kind: 'pause' }),
      expect.objectContaining({
        targets: [
          {
            workspaceId,
            firstPublish: {
              workspace: 'Contoso East',
              name: 'expenses',
              createId: expect.any(String)
            },
            parameters: { REGION: 'East' }
          }
        ]
      })
    ])
    expect(pipelines.review).not.toHaveBeenCalled()
    pipelines.review.mockResolvedValueOnce({
      ...reviewed,
      scripts: { check: 'npm test' },
      destinations: [
        { workspaceId, name: 'expenses', workspace: 'Contoso East', operation: 'create' }
      ]
    })
    await click('Review run')
    expect(await screen.findByText('Create new app')).toBeTruthy()
    expect(screen.queryByRole('navigation')).toBeNull()
    await click('Back to editor')
    expect(screen.getByDisplayValue('East')).toBeTruthy()
    expect(screen.getByText('Destination settings').closest('details')?.open).toBe(true)
    expect(pipelines.start).not.toHaveBeenCalled()
    expect(direct).not.toHaveBeenCalled()
    expect(switchApp).not.toHaveBeenCalled()
  })

  it('blocks collisions, pins the explicitly chosen replacement and asks again after a stale ticket', async () => {
    const { Harness, pipelines } = setup()
    pipelines.catalog.mockResolvedValue({ ...catalog, targets: [], itemName: 'expenses' })
    pipelines.workspaceApps.mockResolvedValue([{ id: itemId, name: 'Expenses' }])
    const replacement = {
      workspaceId,
      itemId,
      workspace: 'Contoso East',
      name: 'Expenses',
      operation: 'replace' as const
    }
    pipelines.review.mockResolvedValue({ ...reviewed, destinations: [replacement] })
    pipelines.start.mockRejectedValueOnce('pipeline:stale')
    render(<Harness enabled />)
    await click(/^Published app:/)
    await click('New pipeline…')
    await click('Choose workspace…')
    await click(/Contoso East/)
    await screen.findByText(/An app already has this name/)
    expect(screen.getByRole('button', { name: 'Add destination' }).hasAttribute('disabled')).toBe(
      true
    )
    await click('Replace existing app')
    expect(screen.getByRole('button', { name: 'Add destination' }).hasAttribute('disabled')).toBe(
      true
    )
    fireEvent.change(screen.getByLabelText('App to replace'), { target: { value: itemId } })
    expect(screen.getByRole('alert').textContent).toContain('Publishing replaces')
    await click('Add destination')
    await click('Build manually')
    await click('Review run')
    const start = await screen.findByRole('button', { name: 'Start pipeline' })
    expect(start.hasAttribute('disabled')).toBe(true)
    expect(pipelines.review.mock.calls[0][1].steps[0]).toMatchObject({
      targets: [
        { workspaceId, itemId, firstPublish: { workspace: 'Contoso East', name: 'Expenses' } }
      ]
    })
    fireEvent.click(
      screen.getByRole('checkbox', { name: /I agree to replace “Expenses” in Contoso East/ })
    )
    await click('Start pipeline')
    expect(pipelines.start).toHaveBeenCalledWith(
      'app',
      reviewed.ticket,
      false,
      [{ workspaceId, itemId }],
      expect.any(Function)
    )
    expect((await screen.findByRole('alert')).textContent).toContain('review it again')
    await click('Try again')
    expect(
      (await screen.findByRole('button', { name: 'Start pipeline' })).hasAttribute('disabled')
    ).toBe(true)
    expect(pipelines.review).toHaveBeenCalledTimes(2)
    expect(pipelines.start).toHaveBeenCalledOnce()
  })

  it('keeps review errors and active runs out of the editor, even when a saved pipeline needs repair', async () => {
    const { Harness, pipelines, direct } = setup(true)
    pipelines.review.mockRejectedValueOnce('pipeline:push')
    render(<Harness enabled />)
    await click('Publish with review')
    expect((await screen.findByRole('alert')).textContent).toContain('push this branch')
    expect(screen.queryByLabelText('Pipeline name')).toBeNull()
    expect(pipelines.catalog).not.toHaveBeenCalled()
    await click('Try again')
    await screen.findByRole('button', { name: 'Start pipeline' })
    await click('Cancel')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(pipelines.start).not.toHaveBeenCalled()
    expect(direct).not.toHaveBeenCalled()
  })
})
