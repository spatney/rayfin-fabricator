import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AskEvent, AskEventEnvelope, AskFile, AskRequest, RayfinStudioApi } from '@shared/ipc'
import { ASK_STOPPED } from '@shared/ipc'
import { createAskConversation, fromSaved, toSaved, type AskExchange } from './conversation'

type Listener = (envelope: AskEventEnvelope) => void

function installApi() {
  let listener: Listener | null = null
  let finish: ((value: unknown) => void) | null = null
  let fail: ((reason: unknown) => void) | null = null
  const ask = {
    listIndex: vi.fn(),
    putIndex: vi.fn(),
    ask: vi.fn(
      () =>
        new Promise((resolve, reject) => {
          finish = resolve
          fail = reject
        })
    ),
    cancel: vi.fn().mockResolvedValue(true),
    approve: vi.fn().mockResolvedValue(true),
    loadHistory: vi.fn().mockResolvedValue(null),
    saveHistory: vi.fn().mockResolvedValue(undefined),
    clearHistory: vi.fn().mockResolvedValue(undefined),
    onIndex: vi.fn(() => () => {}),
    onEvent: vi.fn((cb: Listener) => {
      listener = cb
      return () => {
        listener = null
      }
    })
  }
  window.api = { ask } as unknown as RayfinStudioApi
  return {
    ask,
    send: (askId: string, event: AskEvent) => listener?.({ askId, event }),
    finish: (value: unknown) => finish?.(value),
    fail: (reason: unknown) => fail?.(reason)
  }
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('Ask conversation', () => {
  beforeEach(() => vi.useRealTimers())
  afterEach(() => vi.restoreAllMocks())

  it('builds an answer from its events, with the apps it read and the calls it asked about', async () => {
    const api = installApi()
    const conversation = createAskConversation()
    const asked = conversation.ask('Which region sold most?', { model: 'gpt-x' })
    await tick()
    const id = conversation.getState().exchanges[0].id
    expect(api.ask.ask).toHaveBeenCalledWith(
      expect.objectContaining({
        askId: id,
        question: 'Which region sold most?',
        history: [],
        model: 'gpt-x'
      })
    )
    api.send(id, {
      type: 'activity',
      tool: { id: 't1', name: 'ask_query_app', title: 'Read data in Sales', state: 'running' }
    })
    api.send(id, {
      type: 'source',
      source: { projectId: 'p1', name: 'Sales', source: 'published' }
    })
    api.send(id, {
      type: 'source',
      source: { projectId: 'p1', name: 'Sales', source: 'published' }
    })
    api.send(id, {
      type: 'source',
      source: { projectId: 'p1', name: 'Sales', source: 'local', connector: 'model' }
    })
    api.send(id, {
      type: 'source',
      source: { projectId: 'p1', name: 'Sales', source: 'published', connector: 'model' }
    })
    const approval = {
      id: 'a1',
      projectId: 'p1',
      appName: 'Sales',
      kind: 'function' as const,
      target: 'forecast',
      input: { quarter: 'Q4' },
      reason: 'To project Q4.',
      source: 'published' as const
    }
    api.send(id, { type: 'approval', approval })
    await conversation.approve('a1', false)
    expect(api.ask.approve).toHaveBeenCalledWith('a1', false)
    api.send(id, { type: 'approval-settled', id: 'a1', outcome: 'declined' })
    api.send(id, { type: 'delta', text: 'West ' })
    api.send(id, { type: 'delta', text: 'sold most.' })
    api.send('another-question', { type: 'delta', text: 'not this one' })

    let exchange = conversation.getState().exchanges[0]
    expect(exchange.status).toBe('streaming')
    expect(exchange.answer).toBe('West sold most.')
    expect(
      exchange.sources.map((s) => s.connector ?? s.source),
      'the app’s own data, and its connector read either way'
    ).toEqual(['published', 'model'])
    expect(exchange.approvals).toEqual([{ approval, outcome: 'declined', sending: false }])

    api.finish({ text: 'West sold most.', sources: [], elapsedMs: 1200 })
    await asked
    exchange = conversation.getState().exchanges[0]
    expect(exchange.status).toBe('done')
    expect(exchange.sources, 'the ones that came in stay').toHaveLength(2)
    expect(conversation.getState().busy).toBe(false)
  })

  it('stops, and leaves no call waiting for an answer', async () => {
    const api = installApi()
    const conversation = createAskConversation()
    const asked = conversation.ask('Run the forecast')
    await tick()
    const id = conversation.getState().exchanges[0].id
    api.send(id, {
      type: 'approval',
      approval: {
        id: 'a2',
        projectId: 'p1',
        appName: 'Sales',
        kind: 'function',
        target: 'forecast',
        input: {},
        reason: '',
        source: 'local'
      }
    })
    conversation.stop()
    expect(api.ask.cancel).toHaveBeenCalled()
    api.fail(ASK_STOPPED)
    await asked
    const exchange = conversation.getState().exchanges[0]
    expect(exchange.status).toBe('stopped')
    expect(exchange.approvals[0].outcome).toBe('expired')
  })

  it('replays the answered turns with a follow-up question', async () => {
    const api = installApi()
    const conversation = createAskConversation()
    const first = conversation.ask('How many open deals?')
    await tick()
    api.finish({ text: '12 open deals.', sources: [], elapsedMs: 10 })
    await first
    void conversation.ask('And won?')
    await tick()
    expect(api.ask.ask).toHaveBeenLastCalledWith(
      expect.objectContaining({
        history: [{ question: 'How many open deals?', answer: '12 open deals.' }]
      })
    )
  })

  it('sends the files attached to a question, keeps them with it, and replays them', async () => {
    const api = installApi()
    const conversation = createAskConversation()
    const receipt: AskFile = {
      id: 'aaaaaaaaaaaaaaaa',
      name: 'receipt.png',
      kind: 'image',
      mime: 'image/png',
      size: 1200,
      addedAt: '2026-03-01T10:00:00Z',
      url: 'http://askmedia.localhost/receipt'
    }
    const first = conversation.ask('What did I spend?', { files: [receipt], noImages: true })
    await tick()
    expect(api.ask.ask).toHaveBeenCalledWith(
      expect.objectContaining({ files: ['aaaaaaaaaaaaaaaa'], noImages: true })
    )
    expect(conversation.getState().exchanges[0].files).toEqual([receipt])
    api.finish({ text: '$12.', sources: [], elapsedMs: 10 })
    await first
    void conversation.ask('File it with the March expenses')
    await tick()
    const [request] = api.ask.ask.mock.lastCall as unknown as [AskRequest]
    expect(request.history).toEqual([
      { question: 'What did I spend?', answer: '$12.', files: ['aaaaaaaaaaaaaaaa'] }
    ])
    expect(request.files, 'a question without files sends none').toBeUndefined()
    const saved = JSON.parse(JSON.stringify(toSaved(conversation.getState().exchanges)))
    saved.exchanges[0].files.push({ id: 3 })
    expect(fromSaved(saved)[0].files, 'what doesn’t look like a file is dropped').toEqual([receipt])
    conversation.startNew(['bbbbbbbbbbbbbbbb'])
    expect(
      api.ask.clearHistory,
      'the files waiting for the next question stay'
    ).toHaveBeenCalledWith(['bbbbbbbbbbbbbbbb'])
  })

  it('keeps settled turns on disk, without step output, and reads them back', () => {
    const chart = {
      id: 'm1',
      kind: 'chart' as const,
      title: 'Deals by stage',
      from: 'data' as const,
      chart: { kind: 'bar' as const, x: ['Won'], series: [{ name: 'deals', values: [3] }] }
    }
    const exchanges: AskExchange[] = [
      {
        id: 'x1',
        question: 'Q',
        answer: 'A\n\n![Deals by stage](attachment:m1)',
        tools: [
          { id: 't', name: 'ask_query_app', title: 'Read', state: 'success', output: '3 rows' }
        ],
        sources: [{ projectId: 'p1', name: 'Sales', source: 'local' }],
        attachments: [chart],
        approvals: [],
        status: 'done',
        elapsedMs: 5
      },
      {
        id: 'x2',
        question: 'No answer',
        answer: '',
        tools: [],
        sources: [],
        attachments: [],
        approvals: [],
        status: 'stopped'
      },
      {
        id: 'x3',
        question: 'Mid-answer',
        answer: 'Part',
        tools: [],
        sources: [],
        attachments: [],
        approvals: [],
        status: 'streaming'
      }
    ]
    const saved = JSON.parse(JSON.stringify(toSaved(exchanges)))
    saved.exchanges[1].attachments = [{ id: 7 }, chart]
    const restored = fromSaved(saved)
    expect(restored.map((e) => [e.id, e.status, e.restored])).toEqual([
      ['x1', 'done', true],
      ['x3', 'stopped', true]
    ])
    expect(restored[0].tools[0].output).toBeUndefined()
    expect(restored[0].sources).toEqual(exchanges[0].sources)
    expect(restored[0].attachments).toEqual([chart])
    expect(restored[1].attachments, 'what doesn’t look like one is dropped').toEqual([chart])
    expect(fromSaved({ version: 99, exchanges: [] })).toEqual([])
    expect(fromSaved([{ id: 1 }])).toEqual([])
  })
})
