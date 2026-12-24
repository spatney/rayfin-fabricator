import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within
} from '@testing-library/react'
import type { PipelineIndex, PipelineRun, PublishPipeline } from '@shared/pipelines'
import { catalog, click, project, reviewed, rollout, runOf, setup } from '../../../test/pipelines'
import { ToastProvider } from '../../toast'
import { usePipelines } from './Pipelines'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

/** The run's dialog, opened from Publish. */
async function show(run: PipelineRun, given: Partial<PipelineIndex> = {}) {
  const stage = setup(false, {
    saved: [{ scope: 'private', plan: rollout }],
    runs: [run],
    ...given
  })
  render(<stage.Harness />, { wrapper: ToastProvider })
  await click(
    {
      failed: 'Needs attention',
      paused: 'Waiting for you',
      uncertain: 'Outcome unknown',
      destructive: 'Data loss possible',
      interrupted: 'Interrupted',
      waiting: /^\d\/\d/,
      running: /^\d\/\d/,
      stopped: 'Publish',
      succeeded: 'Publish'
    }[run.status]
  )
  const dialog = within(await screen.findByRole('dialog', { name: /^Pipeline run/ }))
  return { ...stage, dialog }
}

const names = (dialog: ReturnType<typeof within>, look = ''): string[] =>
  dialog
    .getAllByRole('button')
    .filter((button: HTMLElement) => button.className.includes(look))
    .map((button: HTMLElement) => button.textContent?.trim() ?? '')

describe('A pipeline’s run', () => {
  it('goes on from a pause or after Fabricator closed, and asks before it ends', async () => {
    const paused = await show(runOf('paused', ['succeeded', 'succeeded', 'succeeded', 'paused']))
    expect(paused.dialog.getByText('Look at both apps', { selector: 'strong' })).toBeTruthy()
    await click('Continue')
    await waitFor(() =>
      expect(paused.pipelines.action).toHaveBeenCalledWith(
        'app',
        'one',
        'continue',
        'now',
        undefined
      )
    )
    cleanup()

    const closed = await show(runOf('interrupted', ['succeeded']))
    expect(closed.dialog.getByText('Fabricator closed before this was done')).toBeTruthy()
    expect(closed.dialog.getByText('Step 2 of 3 · Finance Lab')).toBeTruthy()
    await click('End run')
    const confirm = within(screen.getByRole('dialog', { name: 'Regional release' }))
    expect(confirm.getByText(/What’s already published stays live/).textContent).not.toContain(
      'GitHub'
    )
    fireEvent.click(confirm.getByRole('button', { name: 'Cancel' }))
    expect(closed.pipelines.action).not.toHaveBeenCalled()
    await click('Resume')
    await waitFor(() =>
      expect(closed.pipelines.action).toHaveBeenCalledWith('app', 'one', 'resume', 'now', undefined)
    )
  })

  it('says what failed, shows its output, and hands it to Help or Copilot', async () => {
    const log = 'vite build\nerror TS2304: Cannot find name'
    const publish = await show(
      runOf('failed', [
        'succeeded',
        'succeeded',
        { status: 'failed', detail: 'Error: TS2304', log }
      ])
    )
    expect(publish.dialog.getByText('Error: TS2304')).toBeTruthy()
    expect(publish.dialog.getByText(/Cannot find name/)).toBeTruthy()
    await click('Find out why')
    expect(publish.help.onDiagnose).toHaveBeenCalledOnce()
    expect(screen.queryByRole('dialog')).toBeNull()
    cleanup()

    const script = await show(
      runOf('failed', [
        { status: 'failed', detail: 'pipeline:scriptFailed', log: '2 tests failed' }
      ])
    )
    expect(script.dialog.getByText('The project script failed.')).toBeTruthy()
    await click('Fix with Copilot')
    expect(script.help.onFix).toHaveBeenCalledWith('check', '2 tests failed')
  })

  it('offers the latest version once the app was fixed, in place of the run that failed', async () => {
    const failed = runOf('failed', [{ status: 'failed', detail: 'pipeline:scriptFailed' }])
    const { dialog, pipelines } = await show(failed)
    expect(names(dialog)).not.toContain('Review the latest version')
    expect(names(dialog, 'btn--primary')).toEqual(['Retry failed steps'])
    expect(pipelines.changed).toHaveBeenCalledWith('app', 'one')
    pipelines.changed.mockResolvedValue(true)
    act(() => void window.dispatchEvent(new Event('focus')))
    expect(await dialog.findByText(/^Your app has changed since. This run publishes/)).toBeTruthy()
    expect(dialog.getByRole('button', { name: 'Retry failed steps' })).toBeTruthy()
    expect(names(dialog, 'btn--primary')).toEqual(['Review the latest version'])

    await click('Review the latest version')
    expect(await screen.findByText(/ends the current one of “Regional release”/)).toBeTruthy()
    expect(pipelines.review).toHaveBeenCalledWith(
      'app',
      rollout,
      false,
      'one',
      expect.any(Function)
    )
    await click('Back to the run')
    expect(await screen.findByText('The project script failed.')).toBeTruthy()

    await click('Review the latest version')
    const again = await screen.findByRole('checkbox', { name: /Allow the listed scripts/ })
    fireEvent.keyDown(again, { key: 'Escape' })
    expect(await screen.findByText('The project script failed.')).toBeTruthy()

    await click('Review the latest version')
    fireEvent.click(await screen.findByRole('checkbox', { name: /Allow the listed scripts/ }))
    pipelines.start.mockResolvedValue({ ...runOf('running', ['running']), id: 'two' })
    await click('Start pipeline')
    await waitFor(() => expect(pipelines.start).toHaveBeenCalledOnce())
    expect(pipelines.action).not.toHaveBeenCalled()
  })

  it('points out when the pipeline changed since, and never substitutes it', async () => {
    const edited: PublishPipeline = { ...rollout, steps: rollout.steps.slice(1) }
    const run = runOf('paused', ['succeeded', 'succeeded', 'succeeded', 'paused'])
    const { dialog, pipelines } = await show(run, { saved: [{ scope: 'private', plan: edited }] })
    expect(dialog.getByText(/^This pipeline has changed since/)).toBeTruthy()
    await click('Review the latest version')
    await screen.findByRole('button', { name: 'Start pipeline' })
    expect(pipelines.review.mock.calls[0][1]).toEqual(edited)
  })

  it('leaves it to you what became of a publish nobody saw end', async () => {
    const run = runOf('uncertain', [
      'succeeded',
      { status: 'uncertain', detail: 'pipeline:cutOff' }
    ])
    const { dialog, openExternal, pipelines } = await show(run)
    expect(dialog.getByText('Fabricator closed while this was running.')).toBeTruthy()
    expect(dialog.getByText(/It isn’t clear whether the new version is live/)).toBeTruthy()
    await click('Open in Fabric')
    const { workspaceId, itemId } = catalog.targets[0]
    expect(openExternal).toHaveBeenCalledWith(
      `https://app.fabric.microsoft.com/groups/${workspaceId}/appbackends/${itemId}`
    )
    expect(names(dialog)).toEqual(expect.arrayContaining(['Publish again', 'Skip']))
    expect(names(dialog)).not.toContain('Retry failed steps')
    await click('It’s published')
    await waitFor(() =>
      expect(pipelines.action).toHaveBeenCalledWith('app', 'one', 'done', 'now', 1)
    )
    cleanup()

    // A new app has no record of its own that could be brought up to date.
    const created = {
      ...run,
      destinations: run.destinations?.map((d) => ({ ...d, operation: 'create' as const }))
    }
    expect(names((await show(created)).dialog)).not.toContain('It’s published')
    cleanup()

    const failed = { status: 'failed' as const, detail: 'pipeline:publishFailed' }
    const both = await show({
      ...run,
      tasks: runOf('uncertain', ['succeeded', failed, 'uncertain']).tasks
    })
    expect(names(both.dialog)).toEqual(
      expect.arrayContaining(['Publish again', 'Retry failed steps'])
    )
  })

  it('asks what to do about a destination once the others are done, and not after the run was ended', async () => {
    const loss = { status: 'destructive' as const, detail: 'pipeline:loss' }
    const { dialog, emit } = await show(runOf('running', ['succeeded', loss, 'running']))
    expect(names(dialog)).not.toContain('Publish anyway…')
    emit({ ...runOf('destructive', ['succeeded', loss, 'succeeded']), updatedAt: 'b' })
    expect(names(dialog)).toContain('Publish anyway…')
    emit({ ...runOf('stopped', ['succeeded', loss, 'succeeded']), updatedAt: 'c' })
    expect(names(dialog)).not.toContain('Publish anyway…')
  })

  it('deletes data only once you agree to it for that destination, or goes on without it', async () => {
    const loss = { status: 'destructive' as const, detail: 'pipeline:loss' }
    const { dialog, pipelines } = await show(runOf('destructive', ['succeeded', 'succeeded', loss]))
    await click('Publish anyway…')
    const confirm = within(screen.getByRole('dialog', { name: 'Regional release' }))
    expect(confirm.getByText(/only for Europe · Finance Europe/)).toBeTruthy()
    expect(pipelines.action).not.toHaveBeenCalled()
    fireEvent.click(confirm.getByRole('button', { name: 'Publish anyway' }))
    await waitFor(() =>
      expect(pipelines.action).toHaveBeenCalledWith('app', 'one', 'force', 'now', 2)
    )
    cleanup()

    const skipped = await show(runOf('destructive', ['succeeded', 'succeeded', loss]))
    fireEvent.click(skipped.dialog.getByRole('button', { name: 'Skip' }))
    await waitFor(() =>
      expect(skipped.pipelines.action).toHaveBeenCalledWith('app', 'one', 'skip', 'now', 2)
    )
    cleanup()

    const only: PublishPipeline = { ...rollout, steps: [rollout.steps[1]] }
    const last = await show(runOf('destructive', ['succeeded', loss], only))
    expect(names(last.dialog)).not.toContain('Skip')
    expect(dialog).toBeTruthy()
  })

  it('takes one action at a time and forgets an error that was dealt with', async () => {
    const { dialog, pipelines } = await show(
      runOf('paused', ['succeeded', 'succeeded', 'succeeded', 'paused'])
    )
    let finish!: (reason: string) => void
    pipelines.action.mockImplementationOnce(() => new Promise((_, reject) => (finish = reject)))
    const go = dialog.getByRole('button', { name: 'Continue' })
    act(() => {
      go.click()
      go.click()
    })
    fireEvent.keyDown(go, { key: 'Escape' })
    expect(screen.getByRole('dialog', { name: /^Pipeline run/ })).toBeTruthy()
    await act(async () => finish('pipeline:stale'))
    expect(pipelines.action).toHaveBeenCalledOnce()
    expect(dialog.getByRole('alert').textContent).toContain('Refresh and review it again')
    pipelines.action.mockResolvedValueOnce(
      runOf('running', ['succeeded', 'succeeded', 'succeeded'])
    )
    fireEvent.click(go)
    await waitFor(() => expect(dialog.queryByRole('alert')).toBeNull())
  })

  it('shows that it’s ending until the publish under way is done', async () => {
    const run = runOf('running', ['succeeded', { status: 'running', phase: 'publish' }])
    const { dialog, pipelines } = await show(run)
    pipelines.action.mockResolvedValue(run)
    await click('End run')
    const confirm = within(screen.getByRole('dialog', { name: 'Regional release' }))
    expect(confirm.getByText(/The app that’s publishing now finishes first/)).toBeTruthy()
    fireEvent.click(confirm.getByRole('button', { name: 'End run' }))
    expect(await dialog.findByText('Ending once this app is published…')).toBeTruthy()
    expect(dialog.getByRole('button', { name: 'End run' }).hasAttribute('disabled')).toBe(true)
  })

  it('follows the runner’s steps as they come, and refreshes the app when one publishes', async () => {
    const first = runOf('running', [{ status: 'running', phase: 'script' }])
    const { dialog, emit, onChanged } = await show(first)
    emit({
      ...runOf('running', ['succeeded', { status: 'running', phase: 'publish' }]),
      updatedAt: 'b'
    })
    expect(dialog.getByText('Actions completed: 1 of 4')).toBeTruthy()
    onChanged.mockClear()
    emit({ ...runOf('running', ['succeeded', 'succeeded', 'running']), updatedAt: 'c' })
    expect(onChanged).toHaveBeenCalledExactlyOnceWith('app')
    emit({
      ...runOf('succeeded', ['succeeded', 'succeeded', 'skipped', 'succeeded']),
      updatedAt: 'd'
    })
    expect(dialog.getByText('Skipped: 1')).toBeTruthy()
    expect(names(dialog)).toContain('Done')
  })

  it('opens only web pages, never what else a run might name', async () => {
    const { dialog, openExternal } = await show(
      runOf('paused', [
        'succeeded',
        { status: 'succeeded', url: 'file:///C:/Windows/System32/calc.exe' },
        { status: 'succeeded', url: 'https://europe.example.test' },
        'paused'
      ])
    )
    const links = dialog.getAllByRole('button', { name: 'Open app' })
    expect(links).toHaveLength(1)
    fireEvent.click(links[0])
    expect(openExternal).toHaveBeenCalledExactlyOnceWith('https://europe.example.test')
  })
})

describe('A run that waits on GitHub', () => {
  const plan: PublishPipeline = {
    id: 'release',
    name: 'Release',
    steps: [
      { kind: 'review', name: 'PR', base: 'main', check: 'preview.yml', requireApproval: true },
      {
        kind: 'workflow',
        name: 'Live',
        provider: 'github',
        mode: 'follow',
        workflow: 'release.yml'
      }
    ]
  }

  it('leads to the pull request when it’s your turn, and looks again as you come back', async () => {
    const url = 'https://github.com/contoso/expenses/pull/7'
    const run = runOf('waiting', [{ status: 'waiting', phase: 'merge', url, remoteId: 7 }], plan)
    const { dialog, openExternal, pipelines } = await show(run)
    expect(dialog.getAllByText('Waiting for you').length).toBeGreaterThan(0)
    await click('Open pull request')
    expect(openExternal).toHaveBeenCalledWith(url)
    expect(pipelines.look).toHaveBeenCalledOnce()
    act(() => void window.dispatchEvent(new Event('focus')))
    expect(pipelines.look).toHaveBeenCalledTimes(2)
    await click('End run')
    expect(screen.getByText(/What runs on GitHub or Azure DevOps goes on/)).toBeTruthy()
  })

  it('says when GitHub can’t be reached, or a workflow never starts', async () => {
    const away = { status: 'waiting' as const, phase: 'reconnect' as const }
    const { dialog, emit } = await show(runOf('waiting', [away], plan))
    expect(dialog.getByText('Can’t reach GitHub. Trying again…')).toBeTruthy()
    const waiting = { status: 'waiting' as const, phase: 'findRun' as const }
    const since = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString()
    emit({
      ...runOf('waiting', ['succeeded', { ...waiting, startedAt: since(1) }], plan),
      updatedAt: 'b'
    })
    expect(dialog.queryByText(/There’s no run of release.yml/)).toBeNull()
    emit({
      ...runOf('waiting', ['succeeded', { ...waiting, startedAt: since(5) }], plan),
      updatedAt: 'c'
    })
    expect(dialog.getByText(/There’s no run of release.yml for this commit yet/)).toBeTruthy()
  })

  it('asks about a workflow whose start wasn’t confirmed, with the page to look at', async () => {
    const start: PublishPipeline = {
      ...plan,
      steps: [{ ...plan.steps[1], mode: 'start' } as PublishPipeline['steps'][1]]
    }
    const { dialog, openExternal, pipelines } = await show(runOf('uncertain', ['uncertain'], start))
    expect(names(dialog)).not.toContain('It’s published')
    await click('Open on provider')
    expect(openExternal).toHaveBeenCalledWith(
      'https://github.com/contoso/expenses/actions/workflows/release.yml'
    )
    await click('Start it again')
    await waitFor(() =>
      expect(pipelines.action).toHaveBeenCalledWith('app', 'one', 'again', 'now', 0)
    )
  })
})

describe('Pipelines of the open project', () => {
  it('keeps the answer and the news for another project out of this one', async () => {
    const failed = runOf('failed', ['failed'])
    const { Harness, pipelines, emit, read } = setup(false, { runs: [runOf('paused', ['paused'])] })
    let answer!: (index: PipelineIndex) => void
    pipelines.index.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
    const view = render(<Harness />)
    view.rerender(<Harness shown={{ ...project, id: 'other', name: 'Other' }} />)
    await screen.findByRole('button', { name: 'Waiting for you' })
    expect(pipelines.index).toHaveBeenLastCalledWith('other')
    await act(async () => answer({ ...read(), runs: [failed] }))
    expect(screen.getByRole('button', { name: 'Waiting for you' })).toBeTruthy()
    emit(failed)
    expect(screen.getByRole('button', { name: 'Waiting for you' })).toBeTruthy()
  })

  it('shows a run of another project only once that’s the open one', async () => {
    setup()
    const { result, rerender } = renderHook(({ shown }) => usePipelines(shown, vi.fn()), {
      initialProps: { shown: project }
    })
    await act(async () => result.current.showRun('other', runOf('failed', ['failed'])))
    expect(result.current.dialog).toBeNull()
    await act(async () => rerender({ shown: { ...project, id: 'other' } }))
    expect(result.current.dialog).not.toBeNull()
    expect(result.current.shown).toBe('other')
  })

  it('closes for what it’s left for, such as the chat or another run', async () => {
    setup()
    const { result } = renderHook(() => usePipelines(project, vi.fn()))
    await act(async () => result.current.control?.open('history'))
    expect(result.current.dialog).not.toBeNull()
    const go = vi.fn()
    act(() => result.current.leave(go))
    expect(go).toHaveBeenCalledOnce()
    expect(result.current.dialog).toBeNull()
    act(() => result.current.leave(() => result.current.showRun('app', runOf('failed', []))))
    expect(result.current.dialog).not.toBeNull()
  })

  it('keeps the choice for Publish when an earlier reading comes in after it', async () => {
    const { Harness, pipelines, read } = setup(false, {
      saved: [{ scope: 'private', plan: rollout }]
    })
    const view = render(<Harness />)
    await click(/^Published app:/)
    let choose!: (index: PipelineIndex) => void
    let answer!: (index: PipelineIndex) => void
    pipelines.select.mockImplementationOnce(() => new Promise((resolve) => (choose = resolve)))
    fireEvent.click(await screen.findByRole('radio', { name: /Regional release/ }))
    pipelines.index.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
    view.rerender(<Harness shown={{ ...project, workspace: 'europe' }} />)
    await act(async () => choose({ ...read(), selectedId: 'rollout' }))
    await act(async () => answer(read()))
    expect(screen.getByRole('button', { name: 'Publish · Regional release' })).toBeTruthy()
  })

  it('goes by what another window did since: another choice, or a run', async () => {
    const saved: PipelineIndex['saved'] = [
      { scope: 'private', plan: rollout },
      { scope: 'private', plan: { ...rollout, id: 'weekly', name: 'Weekly' } }
    ]
    for (const [since, shows] of [
      [{ selectedId: 'weekly' }, /Refresh and review it again/],
      [{ runs: [runOf('running', ['running'])] }, /^Actions completed: 0 of 4/]
    ] as const) {
      const { Harness, pipelines, read } = setup(false, { saved, selectedId: 'rollout' })
      render(<Harness />)
      const publish = await screen.findByRole('button', { name: 'Publish · Regional release' })
      pipelines.index.mockResolvedValue({ ...read(), ...since } as PipelineIndex)
      fireEvent.click(publish)
      expect(await screen.findByText(shows)).toBeTruthy()
      expect(pipelines.review).not.toHaveBeenCalled()
      cleanup()
    }
  })

  it('stays with the new pipeline when its start is refused, not with the run it’s to replace', async () => {
    const { Harness, pipelines, emit } = setup(false, {
      saved: [{ scope: 'private', plan: rollout }],
      runs: [runOf('failed', ['failed'])]
    })
    render(<Harness />)
    await click(/^Published app:/)
    await click('Edit “Regional release”')
    await click('Review run')
    const start = async (): Promise<void> => {
      fireEvent.click(await screen.findByRole('checkbox', { name: /Allow the listed scripts/ }))
      await click('Start pipeline')
    }
    pipelines.start.mockRejectedValueOnce('pipeline:stale')
    await start()
    expect((await screen.findByRole('alert')).textContent).toContain('review it again')
    expect(screen.queryByRole('button', { name: 'Retry failed steps' })).toBeNull()

    // Someone had the earlier run go on meanwhile, so that one shows after all.
    await click('Try again')
    pipelines.start.mockImplementationOnce(async () => {
      emit({ ...runOf('running', ['running']), updatedAt: 'later' })
      throw 'pipeline:busy'
    })
    await start()
    await screen.findByRole('dialog', { name: /^Pipeline run/ })
  })

  it('keeps asking about unsaved edits when another plan was started from their editor', async () => {
    const { Harness, pipelines } = setup(false, {
      saved: [{ scope: 'private', plan: rollout }],
      runs: [runOf('failed', ['failed'])]
    })
    pipelines.changed.mockResolvedValue(true)
    pipelines.start.mockResolvedValue({ ...runOf('running', ['running']), id: 'two' })
    render(<Harness />)
    await click(/^Published app:/)
    await click('New pipeline…')
    await click('Build manually')
    fireEvent.change(await screen.findByLabelText('Pipeline name'), { target: { value: 'Next' } })
    await click(/^Regional release · Needs attention/)
    await click('Review the latest version')
    fireEvent.click(await screen.findByRole('checkbox', { name: /Allow the listed scripts/ }))
    await click('Start pipeline')
    await screen.findByRole('dialog', { name: /^Pipeline run/ })
    await click('Back to editor')
    await click('Close')
    expect(screen.getByText('Discard unsaved pipeline changes?')).toBeTruthy()
  })

  it('goes by whether steps on GitHub are on, also when that changes', async () => {
    const { Harness, pipelines, read, direct } = setup(true)
    const view = render(<Harness providers />)
    await screen.findByRole('button', { name: 'Publish with review' })
    pipelines.index.mockResolvedValue({ ...read(), activeRoute: undefined, providers: false })
    view.rerender(<Harness providers={false} />)
    await click('Publish')
    expect(direct).toHaveBeenCalledOnce()
  })

  it('holds Publish while a chat turn has the app’s files, but not the way to a run', async () => {
    const saved: PipelineIndex['saved'] = [{ scope: 'private', plan: rollout }]
    const idle = setup(false, { saved, selectedId: 'rollout' })
    const view = render(<idle.Harness chatBusy />)
    const publish = await screen.findByRole('button', { name: 'Publish · Regional release' })
    expect(publish.hasAttribute('disabled')).toBe(true)
    view.rerender(<idle.Harness />)
    expect(publish.hasAttribute('disabled')).toBe(false)
    cleanup()

    const working = setup(false, { saved, runs: [runOf('running', ['running'])] })
    render(<working.Harness chatBusy />)
    expect((await screen.findByRole('button', { name: /^1\/3/ })).hasAttribute('disabled')).toBe(
      false
    )
    cleanup()

    // Publishing somewhere else waits for the run, even one that only waits for you.
    for (const runs of [[runOf('paused', ['paused'])], []]) {
      const waits = setup(false, { saved, runs })
      render(<waits.Harness />)
      await click(/^Published app:/)
      const elsewhere = screen.getByRole('button', { name: 'Publish to another workspace…' })
      expect(elsewhere.hasAttribute('disabled')).toBe(runs.length > 0)
      expect(elsewhere.title).toBe(runs.length ? 'Finish or end the current run first.' : '')
      cleanup()
    }
  })

  it('publishes as usual when plans it doesn’t use can’t be read, but never without its choice', async () => {
    const { Harness, direct } = setup(false, {
      saved: [],
      error: 'pipeline:file',
      providers: false
    })
    render(<Harness />)
    await click('Publish')
    expect(direct).toHaveBeenCalledOnce()
    cleanup()
    // The plans could protect the app.
    for (const given of [{ providers: true }, { providers: false, selectedId: 'rollout' }]) {
      const blocked = setup(false, { saved: [], error: 'pipeline:file', ...given })
      render(<blocked.Harness />)
      await click('Publish pipelines')
      expect((await screen.findByRole('alert')).textContent).toContain('fabricator.publish.json')
      expect(blocked.direct).not.toHaveBeenCalled()
      cleanup()
    }
  })

  it('starts over when the pipelines saved here can’t be read', async () => {
    const { Harness, pipelines } = setup(false, { saved: [], error: 'pipeline:records' })
    render(<Harness />)
    await click(/^Published app:/)
    await click('Run history')
    await click('Start over')
    expect(pipelines.startOver).toHaveBeenCalledWith('app')
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it('asks before it drops edits or deletes a pipeline', async () => {
    const { Harness, pipelines } = setup(false, { saved: [{ scope: 'private', plan: rollout }] })
    render(<Harness />)
    await click(/^Published app:/)
    await click('Edit “Regional release”')
    fireEvent.change(await screen.findByLabelText('Pipeline name'), { target: { value: 'Next' } })
    await click('Close')
    expect(screen.getByText('Discard unsaved pipeline changes?')).toBeTruthy()
    await click('Cancel')
    expect(screen.getByDisplayValue('Next')).toBeTruthy()
    await click('Delete')
    expect(screen.getByText(/^Remove “Next”\?/)).toBeTruthy()
    expect(pipelines.remove).not.toHaveBeenCalled()
    fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Publish pipelines' })).getByRole('button', {
        name: 'Confirm'
      })
    )
    await waitFor(() => expect(pipelines.remove).toHaveBeenCalledWith('app', 'rollout', 'original'))
  })

  it('reviews a publish to several apps right from their choice', async () => {
    const { Harness, pipelines } = setup()
    pipelines.review.mockResolvedValue({
      ...reviewed,
      source: { ...reviewed.source, dirty: true }
    })
    render(<Harness />)
    await click(/^Published app:/)
    await click('New pipeline…')
    fireEvent.click(await screen.findByRole('checkbox', { name: /Select all available/ }))
    await click('Review run')
    expect(await screen.findByText('Includes local edits')).toBeTruthy()
    expect(screen.getByText(/Fabricator saves them as a version first/)).toBeTruthy()
    const [step] = pipelines.review.mock.calls[0][1].steps
    expect(step.kind === 'publish' && step.targets).toHaveLength(2)
    await click('Back')
    expect(await screen.findByText('How do you want to publish?')).toBeTruthy()
    expect(pipelines.save).not.toHaveBeenCalled()
  })

  it('keeps a new destination when the apps already published are deselected', async () => {
    const { Harness, pipelines } = setup()
    pipelines.catalog.mockResolvedValue({ ...catalog, itemName: 'expenses' })
    render(<Harness />, { wrapper: ToastProvider })
    await click(/^Published app:/)
    await click('New pipeline…')
    await click('Choose workspace…')
    await click(/Contoso East/)
    await click('Add destination')
    const all = screen.getByRole('checkbox', { name: /Select all available/ })
    fireEvent.click(all)
    expect(screen.getByRole('checkbox', { name: /Europe/, checked: true })).toBeTruthy()
    fireEvent.click(all)
    expect(screen.getByRole('checkbox', { name: /Europe/, checked: false })).toBeTruthy()
    expect(screen.getByText('Create “expenses”')).toBeTruthy()
  })

  it('lets you change the plan of a run that failed, but not of one that works', async () => {
    const saved: PipelineIndex['saved'] = [{ scope: 'private', plan: rollout }]
    for (const [run, locked] of [
      [runOf('failed', ['failed']), false],
      [runOf('running', ['running']), true]
    ] as const) {
      const { Harness, pipelines } = setup(false, { saved, runs: [run] })
      render(<Harness />)
      await click(/^Published app:/)
      const choice = await screen.findByRole('radio', { name: /Regional release/ })
      expect(choice.hasAttribute('disabled')).toBe(locked)
      await click('Edit “Regional release”')
      const review = await screen.findByRole('button', { name: 'Review run' })
      expect(review.hasAttribute('disabled')).toBe(locked)
      if (!locked) {
        fireEvent.click(review)
        await screen.findByText(/ends the current one of “Regional release”/)
        expect(pipelines.review.mock.calls[0][3]).toBe('one')
      } else {
        await click(/^Regional release · 1\/3/)
        await screen.findByRole('dialog', { name: /^Pipeline run/ })
        await click('Back to editor')
        await click('New pipeline')
        fireEvent.click(await screen.findByRole('checkbox', { name: /Select all available/ }))
        const direct = screen.getByRole('button', { name: 'Review run' })
        expect(direct.hasAttribute('disabled')).toBe(true)
      }
      cleanup()
    }
  })
})
