import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import type { PipelineCatalog, PipelineRun, PublishPipeline, ProjectRun } from '@shared/pipelines'
import { catalog, rollout, runOf } from '../../../test/pipelines'
import { mostUrgent } from '../../chatActivity'
import { usePublishActivity } from './activity'
import { invalidPlan, publishedSince, usesPipeline, workflowUrl } from './model'
import { runProgress, stateOf } from './progress'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Checking a plan', () => {
  const issue = (steps: PublishPipeline['steps'], given: Partial<PipelineCatalog> = {}) =>
    invalidPlan({ ...rollout, steps }, { ...catalog, ...given }, [])
  const [script, publish] = rollout.steps
  const review = {
    kind: 'review' as const,
    name: 'PR',
    base: 'main',
    check: '',
    requireApproval: true
  }
  const live = {
    kind: 'workflow' as const,
    name: 'Live',
    provider: 'github' as const,
    mode: 'follow' as const,
    workflow: 'release.yml',
    environment: 'production',
    destination: { workspaceId: catalog.targets[2].workspaceId, itemId: catalog.targets[2].itemId }
  }

  it('says what keeps it from running', () => {
    expect(issue(rollout.steps)).toBeUndefined()
    expect(issue([review, live])).toBeUndefined()
    expect(issue([script], { scripts: [] })).toContain('Choose an existing project script')
    expect(issue([review, publish])).toContain('After a pull request, use a workflow')
    expect(issue([{ ...review, requireApproval: false }, live])).toContain('needs one saved review')
    expect(issue([review, live], { providers: false })).toContain('Settings → Experiments')
    if (publish.kind !== 'publish') throw new Error('unexpected')
    const [lab] = publish.targets
    expect(issue([{ ...publish, targets: [lab, lab] }])).toContain('missing, changed or repeated')
    const connections = { sales: { workspaceId: 'sales', itemId: 'orders' } }
    expect(issue([{ ...publish, targets: [{ ...publish.targets[0], connections }] }])).toContain(
      'Check the input names and values'
    )
  })

  it('protects an app only while the steps that do are on', () => {
    const saved = [
      { scope: 'shared' as const, plan: { ...rollout, id: 'release', steps: [review, live] } }
    ]
    const direct: PublishPipeline = {
      ...rollout,
      steps: [{ kind: 'publish', name: 'Live', finishStep: true, targets: [live.destination] }]
    }
    expect(invalidPlan(direct, catalog, saved)).toContain('requires its review pipeline')
    expect(invalidPlan(direct, { ...catalog, providers: false }, saved)).toBeUndefined()
  })
})

it('holds automatic publishing for a choice, a protected app, a run and plans it can’t read', () => {
  const index = { saved: [], revision: 'a', runs: [], providers: true }
  expect(usesPipeline(index)).toBe(false)
  expect(usesPipeline({ ...index, selectedId: 'rollout' })).toBe(true)
  expect(usesPipeline({ ...index, activeRoute: 'release' })).toBe(true)
  expect(usesPipeline({ ...index, runs: [runOf('paused', ['paused'])] })).toBe(true)
  expect(usesPipeline({ ...index, runs: [runOf('stopped', ['paused'])] })).toBe(false)
  expect(usesPipeline({ ...index, error: 'pipeline:file' })).toBe(true)
  expect(usesPipeline({ ...index, error: 'pipeline:file', providers: false })).toBe(false)
})

describe('A run’s progress', () => {
  it('goes by the action that’s current, and by nothing once the run was ended', () => {
    const run = runOf('running', ['succeeded', { status: 'running', phase: 'copy' }])
    expect(runProgress(run, { index: 0, phase: 'publish', stopping: false }).label).toBe(
      'Preparing a working copy'
    )
    const ended: PipelineRun = { ...run, status: 'stopped' }
    expect(ended.tasks.map((task) => stateOf(task, ended))).toEqual([
      'succeeded',
      'stopped',
      'stopped',
      'stopped'
    ])
    // Fabricator closed while it waited on GitHub.
    const waited = runOf('interrupted', ['succeeded', 'waiting'])
    expect(stateOf(waited.tasks[1], waited)).toBe('interrupted')
  })

  it('links to where a workflow runs, on the right host', () => {
    const step = rollout.steps[0]
    const { source } = runOf('running', [])
    const workflow = { kind: 'workflow' as const, name: 'Live', mode: 'start' as const }
    const github = { ...workflow, provider: 'github' as const, workflow: 'release.yml' }
    expect(workflowUrl(step, source)).toBeUndefined()
    expect(workflowUrl(github, { ...source, githubAccount: 'ana@contoso.ghe.com' })).toBe(
      'https://contoso.ghe.com/contoso/expenses/actions/workflows/release.yml'
    )
    const azure = { ...workflow, provider: 'azure' as const, workflow: '42' }
    expect(workflowUrl({ ...azure, organization: 'contoso', project: 'My team' }, source)).toBe(
      'https://dev.azure.com/contoso/My%20team/_build?definitionId=42'
    )
  })
})

describe('usePublishActivity', () => {
  function follow(unfinished: ProjectRun[] | Promise<ProjectRun[]> = []) {
    let emit!: (change: ProjectRun) => void
    const stop = vi.fn()
    const onNews = vi.fn()
    const onPublished = vi.fn()
    const read = vi.fn(async () => unfinished)
    vi.stubGlobal('api', {
      pipelines: {
        unfinished: read,
        onRun: vi.fn((listener: typeof emit) => {
          emit = listener
          return stop
        })
      }
    })
    const hook = renderHook(
      ({ onScreen }: { onScreen: string | null }) =>
        usePublishActivity(onScreen, onNews, onPublished),
      { initialProps: { onScreen: null } as { onScreen: string | null } }
    )
    const hear = (run: PipelineRun, projectId = 'app'): void => act(() => emit({ projectId, run }))
    return { ...hook, hear, onNews, onPublished, read, stop }
  }

  it('knows what waited when Fabricator opened, and tells what happens since once', async () => {
    const paused = runOf('paused', ['succeeded', 'succeeded', 'succeeded', 'paused'])
    const { result, hear, onNews, unmount, stop } = follow([{ projectId: 'app', run: paused }])
    await act(async () => {})
    expect(result.current).toEqual({ app: 'publishWaiting' })
    hear({ ...paused, updatedAt: 'read again' })
    expect(onNews).not.toHaveBeenCalled()
    hear(runOf('running', ['running']))
    expect(result.current).toEqual({ app: 'publishing' })
    hear(paused)
    hear(runOf('failed', ['failed']), 'other')
    expect(onNews.mock.calls.map(([projectId, , news]) => [projectId, news])).toEqual([
      ['app', 'publishWaiting'],
      ['other', 'publishFailed']
    ])
    unmount()
    expect(stop).toHaveBeenCalledOnce()
  })

  it('takes what it heard over a reading that comes in after it', async () => {
    let answer!: (runs: ProjectRun[]) => void
    const { result, hear } = follow(new Promise((resolve) => (answer = resolve)))
    hear(runOf('running', ['running']))
    await act(async () =>
      answer([
        { projectId: 'app', run: runOf('paused', ['paused']) },
        { projectId: 'other', run: runOf('failed', ['failed']) }
      ])
    )
    expect(result.current).toEqual({ app: 'publishing', other: 'publishFailed' })
  })

  it('catches up with another window’s runs on coming back, which it doesn’t hear of', async () => {
    const waiting = { projectId: 'theirs', run: runOf('paused', ['paused']) }
    const { result, hear, onNews, read, unmount } = follow([
      waiting,
      { projectId: 'over', run: runOf('running', ['running']) }
    ])
    await act(async () => {})
    hear(runOf('succeeded', []), 'ours')
    onNews.mockClear()
    read.mockResolvedValue([{ ...waiting, run: runOf('failed', ['failed']) }])
    await act(async () => void window.dispatchEvent(new Event('focus')))
    expect(result.current).toEqual({ theirs: 'publishFailed', ours: 'published' })
    expect(onNews).not.toHaveBeenCalled()
    unmount()
    window.dispatchEvent(new Event('focus'))
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('says where a run published, each place once', () => {
    const { hear, onPublished } = follow()
    const [lab, europe] = catalog.targets.map((app) => app.workspaceId)
    hear(runOf('running', ['succeeded', 'running']))
    expect(onPublished).not.toHaveBeenCalled()
    hear(runOf('running', ['succeeded', 'succeeded', 'running']))
    hear(runOf('running', ['succeeded', 'succeeded', 'succeeded', 'running']))
    hear(runOf('succeeded', ['succeeded', 'succeeded', 'succeeded', 'succeeded']))
    expect(onPublished.mock.calls.map(([id, , apps]) => [id, apps[0].workspaceId])).toEqual([
      ['app', lab],
      ['app', europe]
    ])

    const destination = { workspaceId: lab, itemId: 'item' }
    const workflow = { kind: 'workflow' as const, name: 'Live', workflow: 'release.yml' }
    const steps = [
      { ...workflow, provider: 'github' as const, mode: 'follow' as const, destination }
    ]
    const live = runOf('succeeded', ['succeeded'], { ...rollout, steps })
    expect(publishedSince(undefined, live)).toEqual([destination])
  })

  it('counts a pull request that’s ready to merge as waiting for you', () => {
    const { result, hear, onNews } = follow()
    const waiting = (phase: 'approval' | 'merge'): PipelineRun =>
      runOf('waiting', [{ status: 'waiting', phase }])
    hear(waiting('approval'))
    expect(result.current).toEqual({ app: 'publishing' })
    expect(onNews).not.toHaveBeenCalled()
    hear(waiting('merge'))
    expect(onNews).toHaveBeenCalledExactlyOnceWith('app', waiting('merge'), 'publishWaiting')
  })

  it('shows a finished run until its project is on screen, and one that was ended not at all', () => {
    const { result, hear, onNews, rerender } = follow()
    hear(runOf('succeeded', []))
    expect(result.current).toEqual({ app: 'published' })
    rerender({ onScreen: 'app' })
    expect(result.current).toEqual({})
    onNews.mockClear()
    hear(runOf('stopped', []), 'other')
    expect(result.current).toEqual({})
    expect(onNews).not.toHaveBeenCalled()
  })

  it('leaves the more urgent of a chat and a run to show', () => {
    expect(
      mostUrgent(
        { one: 'working', two: 'waiting' },
        { one: 'publishFailed', two: 'publishing', three: 'published' }
      )
    ).toEqual({ one: 'publishFailed', two: 'waiting', three: 'published' })
  })
})
