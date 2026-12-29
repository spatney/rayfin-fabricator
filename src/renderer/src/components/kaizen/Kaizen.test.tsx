import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
import type {
  KaizenAnswer,
  KaizenEventEnvelope,
  KaizenMetric,
  KaizenRun,
  KaizenState,
  KaizenSuggestion
} from '@shared/kaizen'
import { makeProject } from '../../../test/harness'
import { ToastProvider } from '../../toast'
import KaizenView from './KaizenView'
import { formatValue, localSchedule, metricName, shortAnswer, trendOf } from './format'
import { buildPrompt, telemetryPrompt } from './prompts'
import { useKaizen, type KaizenController } from './useKaizen'

const project = makeProject('p1')
const NOW = new Date().toISOString()

const errorRate: KaizenMetric = {
  id: 'queries.errorRate',
  group: 'app',
  unit: 'percent',
  now: 4.25,
  before: 0.4
}
const crash: KaizenMetric = {
  id: 'error:1a2b3c4d',
  group: 'error',
  label: 'TypeError: lines is undefined',
  unit: 'count',
  now: 37,
  before: 0,
  sessions: 12
}

const suggestion: KaizenSuggestion = {
  id: 's1',
  kind: 'fix',
  title: 'Open orders without lines',
  why: 'People can’t open an order until it has a line.',
  change: 'Treat an order without lines as empty on the Orders screen.',
  impact: 'high',
  effort: 'small',
  evidence: [
    { type: 'metric', metric: crash },
    {
      type: 'answer',
      answer: {
        id: 'query:1',
        label: 'Which page fails?',
        kql: 'exceptions | summarize count() by page',
        columns: ['page', 'errors'],
        rows: [['Orders', '37']],
        total: 1
      }
    }
  ],
  places: [
    { file: 'src/Orders.tsx', line: 2, first: 1, excerpt: 'function Orders() {\n  lines.map(row)' }
  ],
  watch: crash,
  status: 'open',
  at: NOW
}

/** What the app doesn't record, from a question the telemetry had no answer to. */
const telemetry: KaizenSuggestion = {
  ...suggestion,
  id: 't1',
  kind: 'telemetry',
  title: 'Record when people leave an order',
  evidence: [
    {
      type: 'answer',
      answer: {
        id: 'query:1',
        label: 'Where do people leave an order?',
        kql: 'customEvents | summarize count() by name',
        columns: [],
        rows: [],
        total: 0
      }
    }
  ],
  watch: { id: 'event:5e6f7a8b', group: 'event', label: 'order.left', unit: 'count', now: 0 }
}

const run = (over: Partial<KaizenRun> = {}): KaizenRun => ({
  id: 'r1',
  at: NOW,
  trigger: 'manual',
  outcome: 'reviewed',
  durationMs: 1000,
  added: 1,
  ...over
})

const stateWith = (over: Partial<KaizenState> = {}): KaizenState => ({
  setup: { rayfin: '2.1.0', rayfinOk: true, telemetryOn: true, tracksPages: true, published: true },
  spec: {
    path: '.github/workflows/kaizen.md',
    schedule: { every: 'off' },
    maxSuggestions: 5,
    instructions: 'Mind the errors.'
  },
  runs: [],
  suggestions: [],
  running: false,
  unseen: 0,
  unseenProblem: false,
  ...over
})

afterEach(cleanup)

function show(state: KaizenState, over: Partial<KaizenController> = {}, chatBusy = false) {
  const kaizen: KaizenController = {
    state,
    error: null,
    running: false,
    live: null,
    run: vi.fn(),
    stop: vi.fn(),
    mark: vi.fn().mockResolvedValue(true),
    save: vi.fn().mockResolvedValue(true),
    ...over
  }
  const on = {
    onBuild: vi.fn(),
    onTurnOnTelemetry: vi.fn(),
    onUpdateRayfin: vi.fn(),
    onPublish: vi.fn(),
    onSignIn: vi.fn(),
    onOpenFile: vi.fn()
  }
  const view = (f: KaizenController) => (
    <ToastProvider>
      <KaizenView project={project} kaizen={f} chatBusy={chatBusy} {...on} />
    </ToastProvider>
  )
  const { rerender } = render(view(kaizen))
  return {
    kaizen,
    ...on,
    update: (next: KaizenState, more: Partial<KaizenController> = {}) =>
      rerender(view({ ...kaizen, state: next, ...more }))
  }
}

const button = (name: string): HTMLButtonElement =>
  screen.getByRole('button', { name }) as HTMLButtonElement

describe('KaizenView', () => {
  it('asks for one thing at a time until there’s telemetry to read', () => {
    const setup = { rayfinOk: true, telemetryOn: false, tracksPages: false, published: false }
    const { onTurnOnTelemetry, onPublish, update } = show(stateWith({ setup }))
    expect(button('Run now').disabled).toBe(true)
    expect(screen.queryByRole('button', { name: 'Publish' })).toBeNull()
    fireEvent.click(button('Turn on with Copilot'))
    expect(onTurnOnTelemetry).toHaveBeenCalledOnce()

    update(stateWith({ setup: { ...setup, telemetryOn: true } }))
    fireEvent.click(button('Publish'))
    expect(onPublish).toHaveBeenCalledOnce()

    update(stateWith())
    expect(button('Run now').disabled).toBe(false)
    expect(screen.queryByText('Before the first run')).toBeNull()
  })

  it('says what it’s for until Copilot has looked at the app, also when the first run fails', () => {
    const { kaizen, update } = show(stateWith())
    const purpose = (): HTMLElement | null =>
      screen.queryByRole('heading', { name: 'Find out what to improve next' })
    const at = (): string | undefined =>
      screen
        .getAllByRole('listitem')
        .find((li) => li.getAttribute('aria-current') === 'step')
        ?.querySelector('strong')?.textContent
    expect(purpose()).toBeTruthy()
    expect(at()).toBeUndefined()
    fireEvent.click(button('Run now'))
    expect(kaizen.run).toHaveBeenCalledOnce()

    // The first run goes through the steps that explain it.
    const live = { startedAt: Date.now(), reviewing: false, tools: [] }
    update(stateWith(), { running: true, live })
    expect(at()).toBe('Read')
    update(stateWith(), { running: true, live: { ...live, reviewing: true } })
    expect(at()).toBe('Suggest')

    update(stateWith({ runs: [run({ outcome: 'failed', added: 0, problem: { kind: 'denied' } })] }))
    expect(purpose()).toBeTruthy()
    expect(screen.queryByText('You’re all caught up')).toBeNull()

    update(stateWith({ runs: [run({ added: 0 })] }))
    expect(purpose()).toBeNull()
    expect(screen.getByRole('heading', { name: 'What to improve next' })).toBeTruthy()
    expect(screen.getByText('You’re all caught up')).toBeTruthy()
  })

  it('doesn’t say the user is caught up while Copilot still looks', () => {
    show(stateWith({ runs: [run()] }), { running: true })
    expect(screen.queryByText('You’re all caught up')).toBeNull()
    expect(screen.getByText('Suggestions show up here as Copilot finds them.')).toBeTruthy()
  })

  it('has Kaizen look every week in one step, unless it has a schedule', () => {
    const { kaizen, update } = show(stateWith({ runs: [run({ added: 0 })] }))
    fireEvent.click(button('Have it look every week'))
    expect(kaizen.save).toHaveBeenCalledWith({
      schedule: { every: 'week', on: 'monday', at: '09:00' }
    })
    const daily = stateWith({ runs: [run({ added: 0 })] })
    daily.spec.schedule = { every: 'day', at: '09:00' }
    update(daily)
    expect(screen.queryByRole('button', { name: 'Have it look every week' })).toBeNull()
  })

  it('lists what helps the most for the least work first, and telemetry last', () => {
    const like = (
      id: string,
      impact: 'high' | 'medium',
      effort: 'small' | 'large',
      kind: KaizenSuggestion['kind'] = 'fix'
    ) => ({
      ...suggestion,
      id,
      title: id,
      kind,
      impact,
      effort
    })
    show(
      stateWith({
        runs: [run()],
        suggestions: [
          like('for Kaizen', 'high', 'small', 'telemetry'),
          like('later', 'medium', 'small'),
          like('second', 'high', 'large'),
          like('first', 'high', 'small')
        ]
      })
    )
    expect(
      screen
        .getAllByRole('article')
        .map((card) => within(card).getByRole('heading', { level: 3 }).textContent)
    ).toEqual(['first', 'second', 'later', 'for Kaizen'])
  })

  it('takes a dismissal back, and leaves the focus on the next suggestion', async () => {
    const other = { ...suggestion, id: 's2', title: 'Load orders faster', effort: 'large' as const }
    const { kaizen, update } = show(stateWith({ runs: [run()], suggestions: [suggestion, other] }))
    const card = within(screen.getByRole('article', { name: suggestion.title }))
    const dismiss = card.getByRole('button', { name: 'Dismiss' })
    dismiss.focus()
    fireEvent.click(dismiss)
    update(
      stateWith({ runs: [run()], suggestions: [{ ...suggestion, status: 'dismissed' }, other] })
    )
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('article', { name: other.title }))
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    expect(kaizen.mark).toHaveBeenLastCalledWith('s1', 'open', 'p1')
  })

  it('shows a suggestion with the telemetry’s numbers, and its code and answers on request', () => {
    const { kaizen, onBuild, onOpenFile } = show(
      stateWith({ runs: [run()], suggestions: [suggestion] })
    )
    const card = within(screen.getByRole('article', { name: suggestion.title }))
    expect(card.getByText('TypeError: lines is undefined')).toBeTruthy()
    expect(card.getByText('37')).toBeTruthy()
    expect(card.getByText('in 12 visits')).toBeTruthy()
    // What chat would be asked for is always in view.
    expect(card.getByText(suggestion.change)).toBeTruthy()
    expect(card.queryByRole('table')).toBeNull()

    fireEvent.click(card.getByRole('button', { name: 'Details' }))
    expect(card.getByRole('cell', { name: 'Orders' })).toBeTruthy()
    fireEvent.click(card.getByRole('button', { name: 'src/Orders.tsx:2' }))
    expect(onOpenFile).toHaveBeenCalledWith('src/Orders.tsx', 2)

    fireEvent.click(card.getByRole('button', { name: 'Dismiss' }))
    expect(kaizen.mark).toHaveBeenCalledWith('s1', 'dismissed')
    fireEvent.click(card.getByRole('button', { name: 'Fix with Copilot' }))
    expect(onBuild).toHaveBeenCalledWith(suggestion)
  })

  it('keeps an answer that doesn’t read at a glance for its table', () => {
    // Kept by v1.91.0: single events, with times, ids and JSON.
    const listed: KaizenAnswer = {
      id: 'query:2',
      label: 'What happened?',
      kql: 'exceptions | take 13',
      columns: ['timestamp', 'page', 'details'],
      rows: [['2026-12-28T19:25:35.309Z', '', '[{"type":"SdkError"}]']],
      total: 13
    }
    const raw: KaizenSuggestion = {
      ...suggestion,
      change: 'Retry `list()` once.',
      evidence: [...suggestion.evidence, { type: 'answer', answer: listed }]
    }
    show(stateWith({ runs: [run()], suggestions: [raw] }))
    const card = within(screen.getByRole('article', { name: suggestion.title }))
    expect(card.getByText('Orders · 37')).toBeTruthy()
    expect(card.queryByText(/SdkError/)).toBeNull()
    expect(card.getByText('13 rows')).toBeTruthy()
    expect(card.getByText('list()').tagName).toBe('CODE')

    fireEvent.click(card.getByRole('button', { name: 'See the answer' }))
    const table = within(
      card.getByText(listed.label, { selector: 'figcaption' }).parentElement as HTMLElement
    )
    expect(table.getByRole('cell', { name: /SdkError/ })).toBeTruthy()
    // Nothing was in that column.
    expect(table.getAllByRole('columnheader').map((th) => th.textContent)).toEqual([
      'timestamp',
      'details'
    ])
  })

  it('waits for the chat before it sends anything there', () => {
    show(stateWith({ suggestions: [suggestion] }), {}, true)
    expect(button('Fix with Copilot').disabled).toBe(true)
    expect(screen.getByText(/Copilot is working in this app’s chat/)).toBeTruthy()
  })

  it('says whether building a suggestion helped', () => {
    const sent = (now?: number): KaizenState =>
      stateWith({
        runs: [run()],
        suggestions: [
          {
            ...suggestion,
            status: 'sent',
            closedAt: NOW,
            latest: now === undefined ? undefined : { ...crash, now }
          }
        ]
      })
    const { kaizen, update } = show(sent())
    fireEvent.click(screen.getByRole('tab', { name: /Sent to chat/ }))
    expect(
      screen.getByText('After you publish this, the next run shows whether it helped.')
    ).toBeTruthy()
    update(sent(2))
    expect(screen.getByText('Better since then')).toBeTruthy()
    expect(
      screen.getByText('TypeError: lines is undefined: 37 when it was suggested, 2 at the last run')
    ).toBeTruthy()
    update(sent(37))
    expect(screen.getByText('No change since then')).toBeTruthy()
    update(sent(50))
    expect(screen.getByText('Worse since then')).toBeTruthy()
    // Nothing to measure isn't the same as no change.
    const unknown = sent()
    unknown.suggestions[0].latest = { ...errorRate, now: undefined }
    update(unknown)
    expect(screen.queryByText('No change since then')).toBeNull()
    fireEvent.click(button('Move back to suggestions'))
    expect(kaizen.mark).toHaveBeenCalledWith('s1', 'open')
  })

  it('says what telemetry is for, and what nobody recorded', () => {
    const { onBuild } = show(stateWith({ runs: [run()], suggestions: [telemetry] }))
    const card = within(screen.getByRole('article', { name: telemetry.title }))
    expect(card.getByText('For better suggestions')).toBeTruthy()
    expect(card.queryByText('High impact')).toBeNull()
    expect(card.getByText('Nothing recorded')).toBeTruthy()
    expect(card.queryByRole('button', { name: 'See the answer' })).toBeNull()

    fireEvent.click(card.getByRole('button', { name: 'Details' }))
    expect(card.queryByRole('table')).toBeNull()
    expect(card.getByText('customEvents | summarize count() by name')).toBeTruthy()
    fireEvent.click(card.getByRole('button', { name: 'Add with Copilot' }))
    expect(onBuild).toHaveBeenCalledWith(telemetry)
  })

  it('says when the app records what telemetry added', () => {
    const sent = (now?: number): KaizenState =>
      stateWith({
        runs: [run()],
        suggestions: [
          {
            ...telemetry,
            status: 'sent',
            closedAt: NOW,
            latest: now === undefined ? undefined : { ...telemetry.watch!, now }
          }
        ]
      })
    const { update } = show(sent())
    fireEvent.click(screen.getByRole('tab', { name: /Sent to chat/ }))
    const waits = 'After you publish this and people use the app, Kaizen can use what it records.'
    expect(screen.getByText(waits)).toBeTruthy()
    // Read again before it was published, or before anyone did it.
    update(sent(0))
    expect(screen.getByText(waits)).toBeTruthy()
    expect(screen.queryByText('No change since then')).toBeNull()
    update(sent(12))
    expect(screen.getByText('Kaizen can see this now')).toBeTruthy()
    expect(
      screen.getByText('Event “order.left”: 0 when it was suggested, 12 at the last run')
    ).toBeTruthy()
  })

  it('offers what would fix a run that failed', () => {
    const failed = (
      kind: NonNullable<KaizenRun['problem']>['kind'],
      detail?: string
    ): KaizenState =>
      stateWith({ runs: [run({ outcome: 'failed', added: 0, problem: { kind, detail } })] })
    const { kaizen, onPublish, onSignIn, onTurnOnTelemetry, update } = show(failed('notEnabled'))
    // Telemetry is on in the project, so it only has to reach the published app.
    fireEvent.click(button('Publish'))
    expect(onPublish).toHaveBeenCalledOnce()

    const off = failed('notEnabled')
    update({ ...off, setup: { ...off.setup, telemetryOn: false, published: true } })
    expect(screen.getByText('Telemetry is off in this app. Turn it on, then publish.')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: 'Turn on with Copilot' })[0])
    expect(onTurnOnTelemetry).toHaveBeenCalledOnce()

    update(failed('signIn'))
    fireEvent.click(button('Sign in to Fabric'))
    expect(onSignIn).toHaveBeenCalledOnce()

    update(failed('failed', 'HTTP 500'))
    expect(screen.getByText(/HTTP 500/)).toBeTruthy()
    fireEvent.click(button('Try again'))
    expect(kaizen.run).toHaveBeenCalledOnce()
  })

  it('says a quiet run didn’t ask Copilot, and lets the user have it look anyway', () => {
    const { kaizen } = show(
      stateWith({ runs: [run({ outcome: 'quiet', trigger: 'schedule', added: 0 })] })
    )
    fireEvent.click(button('Have it look anyway'))
    expect(kaizen.run).toHaveBeenCalledOnce()
  })

  it('saves the schedule as it’s chosen and the instructions when asked', () => {
    const { kaizen, update } = show(stateWith())
    fireEvent.change(screen.getByLabelText('Schedule'), { target: { value: 'week' } })
    expect(kaizen.save).toHaveBeenLastCalledWith({
      schedule: { every: 'week', on: 'monday', at: '09:00' }
    })

    const weekly = stateWith()
    weekly.spec.schedule = { every: 'week', on: 'monday', at: '09:00' }
    update(weekly)
    fireEvent.change(screen.getByLabelText('Day'), { target: { value: 'friday' } })
    expect(kaizen.save).toHaveBeenLastCalledWith({
      schedule: { every: 'week', on: 'friday', at: '09:00' }
    })
    // Clearing the time to type another isn't a time to save.
    fireEvent.change(screen.getByLabelText('Time'), { target: { value: '' } })
    expect(kaizen.save).toHaveBeenCalledTimes(2)

    const text = screen.getByLabelText('What to look for') as HTMLTextAreaElement
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    fireEvent.change(text, { target: { value: 'Mind the slow pages.' } })
    // The file changed meanwhile: what's being typed stays.
    const changed = stateWith()
    changed.spec.instructions = 'From the file.'
    update(changed)
    expect(text.value).toBe('Mind the slow pages.')
    fireEvent.click(button('Save'))
    expect(kaizen.save).toHaveBeenLastCalledWith({ instructions: 'Mind the slow pages.' })
  })
})

describe('useKaizen', () => {
  let emit: (envelope: KaizenEventEnvelope) => void
  const api = {
    load: vi.fn(),
    save: vi.fn(),
    run: vi.fn(),
    cancel: vi.fn(),
    mark: vi.fn(),
    seen: vi.fn(),
    onEvent: vi.fn((cb: typeof emit) => {
      emit = cb
      return () => {}
    })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    api.load.mockResolvedValue(stateWith({ unseen: 1 }))
    api.seen.mockResolvedValue(undefined)
    ;(window as unknown as { api: unknown }).api = { kaizen: api }
  })

  const mount = (visible: boolean, onNews = vi.fn()) => ({
    onNews,
    ...renderHook(
      (props: { visible: boolean }) =>
        useKaizen(project, { enabled: true, visible: props.visible, refreshKey: 0, onNews }),
      { initialProps: { visible } }
    )
  })

  it('follows a run as it goes, and reads what it left when it’s over', async () => {
    const { result } = mount(false)
    await waitFor(() => expect(result.current.state).toBeTruthy())
    act(() => emit({ projectId: 'p1', event: { type: 'started', trigger: 'manual' } }))
    act(() => emit({ projectId: 'p1', event: { type: 'reading', source: 'pages' } }))
    expect(result.current).toMatchObject({
      running: true,
      live: { source: 'pages', reviewing: false }
    })
    act(() => emit({ projectId: 'p1', event: { type: 'reviewing' } }))
    act(() => emit({ projectId: 'p1', event: { type: 'suggestion', suggestion } }))
    act(() =>
      emit({
        projectId: 'p1',
        event: { type: 'suggestion', suggestion: { ...suggestion, title: 'Again' } }
      })
    )
    expect(result.current.state?.suggestions.map((s) => s.title)).toEqual(['Again'])

    // One the user dismissed meanwhile stays so, also when Copilot finds it again.
    api.mark.mockResolvedValue(
      stateWith({ running: true, suggestions: [{ ...suggestion, status: 'dismissed' }] })
    )
    await act(async () => void (await result.current.mark('s1', 'dismissed')))
    act(() => emit({ projectId: 'p1', event: { type: 'suggestion', suggestion } }))
    expect(result.current.state?.suggestions.map((s) => s.status)).toEqual(['dismissed'])

    api.load.mockResolvedValue(stateWith({ runs: [run()], suggestions: [suggestion] }))
    act(() => emit({ projectId: 'p1', event: { type: 'done', run: run() } }))
    await waitFor(() => expect(result.current.state?.runs).toHaveLength(1))
    expect(result.current.running).toBe(false)
  })

  it('forgets a run that ended while Kaizen was off', async () => {
    const { result, rerender } = renderHook(
      (props: { enabled: boolean }) =>
        useKaizen(project, {
          enabled: props.enabled,
          visible: false,
          refreshKey: 0,
          onNews: vi.fn()
        }),
      { initialProps: { enabled: true } }
    )
    await waitFor(() => expect(result.current.state).toBeTruthy())
    act(() => emit({ projectId: 'p1', event: { type: 'started', trigger: 'manual' } }))
    expect(result.current.running).toBe(true)
    rerender({ enabled: false })
    rerender({ enabled: true })
    await waitFor(() => expect(result.current.state).toBeTruthy())
    expect(result.current.running).toBe(false)
  })

  it('asks after a run in another window until it’s over', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      api.load.mockResolvedValue(stateWith({ running: true }))
      const { result } = mount(false)
      await waitFor(() => expect(result.current).toMatchObject({ running: true, live: null }))
      api.load.mockResolvedValue(stateWith({ runs: [run()] }))
      await act(() => vi.advanceTimersByTimeAsync(5_000))
      expect(result.current.running).toBe(false)
      const asked = api.load.mock.calls.length
      await act(() => vi.advanceTimersByTimeAsync(15_000))
      expect(api.load).toHaveBeenCalledTimes(asked)
    } finally {
      vi.useRealTimers()
    }
  })

  it('tells of scheduled runs in any project, and leaves the open one alone', async () => {
    const { result, onNews } = mount(false)
    await waitFor(() => expect(result.current.state).toBeTruthy())
    act(() => emit({ projectId: 'p2', event: { type: 'started', trigger: 'schedule' } }))
    expect(result.current.running).toBe(false)
    act(() => emit({ projectId: 'p2', event: { type: 'done', run: run({ trigger: 'schedule' }) } }))
    expect(onNews).toHaveBeenCalledWith('p2', expect.objectContaining({ added: 1 }))
    expect(api.load).toHaveBeenCalledOnce()
    act(() => emit({ projectId: 'p1', event: { type: 'done', run: run() } }))
    expect(onNews).toHaveBeenCalledOnce()
  })

  it('counts what’s new as seen once it’s on screen', async () => {
    const { result, rerender } = mount(false)
    await waitFor(() => expect(result.current.state?.unseen).toBe(1))
    expect(api.seen).not.toHaveBeenCalled()
    api.load.mockResolvedValue(stateWith())
    rerender({ visible: true })
    await waitFor(() => expect(result.current.state?.unseen).toBe(0))
    expect(api.seen).toHaveBeenCalledWith('p1')
  })

  it('takes a dismissal back in the project it was made in, whichever is open by then', async () => {
    const { result } = mount(false)
    await waitFor(() => expect(result.current.state).toBeTruthy())
    const shown = result.current.state
    api.mark.mockResolvedValue(stateWith({ suggestions: [suggestion] }))
    await act(async () => expect(await result.current.mark('s1', 'open', 'p0')).toBe(true))
    expect(api.mark).toHaveBeenCalledWith('p0', 's1', 'open')
    expect(result.current.state).toBe(shown)
  })

  it('says why something couldn’t be done, and keeps what it knew', async () => {
    const { result } = mount(false)
    await waitFor(() => expect(result.current.state).toBeTruthy())
    api.save.mockRejectedValue('Something else is changing this project.')
    await act(async () => expect(await result.current.save({ maxSuggestions: 3 })).toBe(false))
    expect(result.current.error).toBe('Something else is changing this project.')
    expect(result.current.state).toBeTruthy()
  })
})

describe('what Kaizen says', () => {
  it('names and writes numbers for people', () => {
    expect(metricName(errorRate)).toBe('Data queries: error rate')
    expect(
      metricName({ ...errorRate, id: 'function:1.p95Ms', group: 'function', label: 'send' })
    ).toBe('send: slowest 5%')
    expect([formatValue(4.25, 'percent', 'en-US'), formatValue(850, 'ms', 'en-US')]).toEqual([
      '4.3%',
      '850 ms'
    ])
    expect([formatValue(1260, 'ms', 'en-US'), formatValue(undefined, 'ms')]).toEqual([
      '1.3 sec',
      '–'
    ])
    expect(trendOf(errorRate)).toEqual({ direction: 'up', tone: 'bad' })
    expect(trendOf({ ...errorRate, id: 'signIns.calls', unit: 'count' })?.tone).toBe('plain')
  })

  it('names an error once when its type is its message', () => {
    const named = (label: string): string => metricName({ ...crash, label })
    expect(named('Timed out after #ms: Timed out after #ms')).toBe('Timed out after #ms')
    expect(named('TypeError: TypeError: x is undefined')).toBe('TypeError: x is undefined')
    for (const label of [crash.label ?? '', 'E: Error in the parser'])
      expect(named(label)).toBe(label)
  })

  it('has a headline only for an answer that reads at a glance', () => {
    const first = (...row: string[]): string | null =>
      shortAnswer({ id: 'q', label: '', kql: '', columns: [], rows: [row], total: 1 })
    expect(first('Expenses', '', '37')).toBe('Expenses · 37')
    for (const row of [
      [],
      [''],
      ['2026-12-28T19:25:04.482Z', '5'],
      ['76c6668f775349184df481489f1e7078'],
      ['{"a":1}'],
      ['a', 'b', 'c', 'd'],
      ['A message that goes on for much longer than fits on a line']
    ]) {
      expect(first(...row)).toBeNull()
    }
  })

  it('shows a time given in UTC as this computer’s', () => {
    const next = new Date(2026, 11, 28, 1, 5)
    expect(
      localSchedule({ every: 'week', on: 'sunday', at: '23:59', utc: 0 }, next.toISOString())
    ).toEqual({
      every: 'week',
      on: 'monday',
      at: '01:05'
    })
    const local = { every: 'day', at: '09:00' } as const
    expect(localSchedule(local, next.toISOString())).toBe(local)
  })

  it('gives chat what the card shows', () => {
    const { display, prompt } = buildPrompt(suggestion)
    expect(display).toBe('Build this suggestion from Kaizen: Open orders without lines')
    for (const part of [
      suggestion.why,
      suggestion.change,
      '- TypeError: lines is undefined: 37, in 12 visits (0 in the period before)',
      '- Which page fails?\n  page | errors\n  Orders | 37',
      '`src/Orders.tsx`, line 2:\n```\nfunction Orders() {\n  lines.map(row)\n```'
    ]) {
      expect(prompt).toContain(part)
    }
    expect(prompt).not.toContain('Never record')
  })

  it('tells chat what telemetry to add by which name, and what never to record', () => {
    const { prompt } = buildPrompt(telemetry)
    for (const part of [
      "telemetry the app doesn't record yet",
      '- Where do people leave an order?: nothing recorded',
      'Name the event exactly `order.left`',
      'Never record names, emails, what people type'
    ]) {
      expect(prompt).toContain(part)
    }
    // Detail for an event that's there has no name of its own.
    expect(buildPrompt({ ...telemetry, watch: undefined }).prompt).not.toContain('Name the event')
    expect(telemetryPrompt().prompt).toContain('Never record names, emails, what people type')
  })
})
