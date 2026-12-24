import type { JSX } from 'react'
import { act, fireEvent, screen } from '@testing-library/react'
import { vi } from 'vitest'
import type { StudioProject } from '@shared/ipc'
import type {
  PipelineCatalog,
  PipelineIndex,
  PipelineReview,
  PipelineRun,
  PipelinesApi,
  PipelineTask,
  PublishPipeline,
  SavedPipeline
} from '@shared/pipelines'
import DeploymentsControl from '../src/components/DeploymentsControl'
import { usePipelines } from '../src/components/pipelines/Pipelines'
import { withReview } from '../src/components/pipelines/model'
import { OverlayProvider } from '../src/overlay'

export const project: StudioProject = {
  id: 'app',
  name: 'Expenses',
  path: 'C:\\projects\\expenses',
  addedAt: '2026-01-01',
  workspace: 'lab',
  workspaceName: 'Lab',
  lastDeploy: { url: 'https://lab.example.test', status: 'success' }
}
export const catalog: PipelineCatalog = {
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
  connectors: ['sales'],
  providers: true
}
export const reviewed: PipelineReview = {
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
export const workspaceId = '44444444-4444-4444-8444-444444444444'
export const itemId = '55555555-5555-4555-8555-555555555555'

/** Publish to Lab and Europe once a check passes, then wait. */
export const rollout: PublishPipeline = {
  id: 'rollout',
  name: 'Regional release',
  steps: [
    { kind: 'script', name: 'Verify', script: 'check' },
    {
      kind: 'publish',
      name: 'Regions',
      finishStep: true,
      targets: catalog.targets
        .slice(0, 2)
        .map(({ workspaceId, itemId }) => ({ workspaceId, itemId }))
    },
    { kind: 'pause', name: 'Look', message: 'Look at both apps' }
  ]
}

type Outcome = PipelineTask['status'] | Partial<PipelineTask>

/** A run of `plan`, by what became of each of its tasks. Those left out are queued. */
export function runOf(
  status: PipelineRun['status'],
  outcomes: Outcome[],
  plan: PublishPipeline = rollout
): PipelineRun {
  const tasks = plan.steps
    .flatMap((step, i): Pick<PipelineTask, 'step' | 'target'>[] =>
      step.kind === 'publish'
        ? step.targets.map((_, target) => ({ step: i, target }))
        : [{ step: i }]
    )
    .map((task, i): PipelineTask => {
      const outcome = outcomes[i] ?? 'queued'
      const known = typeof outcome === 'string' ? { status: outcome } : outcome
      return { status: 'queued', attempts: 1, startedAt: '2026-01-01T10:00:00Z', ...task, ...known }
    })
  return {
    id: 'one',
    plan,
    source: reviewed.source,
    destinations: catalog.targets.map((target) => ({ ...target, operation: 'update' })),
    startedAt: '2026-01-01T10:00:00Z',
    updatedAt: 'now',
    status,
    tasks
  }
}

export function setup(protectedApp = false, given: Partial<PipelineIndex> = {}) {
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
    runs: [],
    providers: true,
    ...given
  }
  let checked: PublishPipeline
  const listeners = new Set<Parameters<PipelinesApi['onRun']>[0]>()
  const pipelines = {
    index: vi.fn(async () => index),
    onRun: vi.fn<PipelinesApi['onRun']>((listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }),
    look: vi.fn<PipelinesApi['look']>().mockResolvedValue(undefined),
    changed: vi.fn<PipelinesApi['changed']>().mockResolvedValue(false),
    startOver: vi.fn<PipelinesApi['startOver']>(async () => {
      index = { ...index, error: undefined }
      return index
    }),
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
    remove: vi.fn<PipelinesApi['remove']>(async (_id, plan) => {
      index = { ...index, saved: index.saved.filter((entry) => entry.plan.id !== plan) }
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
    action: vi.fn<PipelinesApi['action']>(async () => {
      const run: PipelineRun = {
        ...index.runs[0],
        status: 'succeeded',
        tasks: index.runs[0].tasks.map((task) => ({ ...task, status: 'succeeded' }))
      }
      index = { ...index, runs: [run] }
      return run
    })
  }
  /** The runner saved a step of a run. */
  const emit = (run: PipelineRun): void => {
    index = { ...index, runs: [run, ...index.runs.filter((r) => r.id !== run.id)] }
    act(() => listeners.forEach((listener) => listener({ projectId: project.id, run })))
  }
  /** What the runner has saved. */
  const read = (): PipelineIndex => index
  const help = { onDiagnose: vi.fn(), onFix: vi.fn() }
  const openExternal = vi.fn()
  const direct = vi.fn()
  const switchApp = vi.fn()
  const onChanged = vi.fn()
  vi.stubGlobal('api', {
    openExternal,
    pipelines,
    deploy: { list: vi.fn().mockResolvedValue(catalog.targets) },
    fabric: {
      projectSemanticModels: vi.fn().mockResolvedValue([]),
      listWorkspaces: vi.fn().mockResolvedValue({ ok: true, workspaces: [] })
    }
  })
  function Harness({
    enabled = true,
    shown = project,
    chatBusy,
    providers
  }: {
    enabled?: boolean
    shown?: StudioProject
    chatBusy?: boolean
    providers?: boolean
  }): JSX.Element {
    const { control, dialog } = usePipelines(enabled ? shown : null, onChanged, {}, help, providers)
    return (
      <OverlayProvider>
        <DeploymentsControl
          project={shown}
          running={false}
          chatBusy={chatBusy}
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
  return { pipelines, direct, switchApp, help, openExternal, onChanged, emit, read, Harness }
}

export const click = async (name: string | RegExp): Promise<void> => {
  fireEvent.click(await screen.findByRole('button', { name }))
}
