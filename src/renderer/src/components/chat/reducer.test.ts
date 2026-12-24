import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatToolCall, SupportingReview } from '@shared/ipc'
import { reduceChatMessage } from './reducer'
import { ChatEventBuffer } from './eventCoalescer'
import { REASONING_STORE_MAX, segmentsForStorage, segmentsFromStorage } from './storage'
import type { UIChatMessage } from './types'

const base = (): UIChatMessage => ({
  id: 'a',
  turnId: 't',
  role: 'assistant',
  text: '',
  tools: [],
  segments: [],
  pending: true
})
const running: ChatToolCall = { id: 'x', name: 'powershell', title: 'Build', state: 'running' }

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(1_000)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('reduceChatMessage streaming additions', () => {
  it('streams reasoning into one block and stamps its duration when text starts', () => {
    let m = reduceChatMessage(base(), { type: 'reasoning', id: 'r1', text: 'Let me ' })
    m = reduceChatMessage(m, { type: 'reasoning', id: 'r1', text: 'think' })
    expect(m.segments).toEqual([
      { kind: 'reasoning', id: 'r1', text: 'Let me think', startedAt: 1_000 }
    ])
    vi.setSystemTime(3_500)
    m = reduceChatMessage(m, { type: 'delta', text: 'Done.' })
    expect(m.segments).toEqual([
      { kind: 'reasoning', id: 'r1', text: 'Let me think', startedAt: 1_000, elapsedMs: 2_500 },
      { kind: 'text', text: 'Done.' }
    ])
  })

  it('starts a new block for a new reasoning id and closes reasoning at steps and turn end', () => {
    let m = reduceChatMessage(base(), { type: 'reasoning', id: 'r1', text: 'a' })
    vi.setSystemTime(1_400)
    m = reduceChatMessage(m, { type: 'reasoning', id: 'r2', text: 'b' })
    m = reduceChatMessage(m, { type: 'tool-start', tool: running })
    expect(m.segments?.map((s) => (s.kind === 'reasoning' ? [s.id, s.elapsedMs] : s.kind))).toEqual(
      [['r1', 400], ['r2', 0], 'tool']
    )
    const ended = reduceChatMessage(
      reduceChatMessage(base(), { type: 'reasoning', id: 'r', text: 'x' }),
      {
        type: 'result',
        ok: true,
        filesModified: [],
        ranDeploy: false
      }
    )
    expect(ended.segments?.[0]).toMatchObject({ kind: 'reasoning', elapsedMs: 0 })
  })

  it('timestamps steps, shows live output while running, and keeps the final details', () => {
    let m = reduceChatMessage(base(), { type: 'tool-start', tool: running })
    expect(m.tools[0].startedAt).toBe(1_000)
    m = reduceChatMessage(m, { type: 'tool-output', id: 'x', text: 'vite building' })
    expect(m.tools[0].output).toBe('vite building')
    const same = reduceChatMessage(m, { type: 'tool-output', id: 'x', text: 'vite building' })
    expect(same).toBe(m)
    vi.setSystemTime(35_000)
    m = reduceChatMessage(m, {
      type: 'tool-end',
      id: 'x',
      state: 'success',
      output: 'built',
      exitCode: 0,
      diff: '@@ -1 +1 @@\n-a\n+b',
      added: 1,
      removed: 1
    })
    expect(m.tools[0]).toMatchObject({
      state: 'success',
      output: 'built',
      exitCode: 0,
      added: 1,
      removed: 1,
      endedAt: 35_000
    })
    // Output arriving after the step ended is ignored.
    expect(
      reduceChatMessage(m, { type: 'tool-output', id: 'x', text: 'late' }).tools[0].output
    ).toBe('built')
  })

  it('settles steps still running when the turn ends', () => {
    let m = reduceChatMessage(base(), { type: 'tool-start', tool: running })
    vi.setSystemTime(9_000)
    m = reduceChatMessage(m, { type: 'error', text: 'Stopped' })
    expect(m.tools[0]).toMatchObject({ state: 'error', endedAt: 9_000 })
  })

  it('leaves no question open once the turn stops, and forgets a stop that came too late', () => {
    const waiting: UIChatMessage = {
      ...base(),
      stopped: true,
      questions: [{ id: 'q', question: 'Bar or line?', choices: ['Bar'], allowFreeform: false, state: 'pending' }]
    }
    const result = (ok: boolean): UIChatMessage =>
      reduceChatMessage(waiting, { type: 'result', ok, filesModified: [], ranDeploy: false })
    const interrupted = [expect.objectContaining({ state: 'interrupted' })]
    expect(result(false)).toMatchObject({ stopped: true, questions: interrupted })
    expect(reduceChatMessage(waiting, { type: 'error', text: 'Offline' }).questions).toEqual(interrupted)
    expect(result(true).stopped).toBeUndefined()
  })
})

describe('reduceChatMessage subagents', () => {
  const task: ChatToolCall = {
    id: 'task1',
    name: 'task',
    title: 'Build the screens',
    state: 'running'
  }
  const step = (id: string, parent: string): ChatToolCall => ({
    id,
    name: 'create',
    title: `src/${id}.tsx`,
    state: 'running',
    parent
  })

  it('puts a subagent’s steps under the step that started it, and follows the agent’s run', () => {
    let m = reduceChatMessage(base(), { type: 'tool-start', tool: task })
    // A background agent keeps working after the step that started it ends.
    m = reduceChatMessage(m, { type: 'tool-end', id: 'task1', state: 'success' })
    m = reduceChatMessage(m, {
      type: 'agent',
      id: 'task1',
      name: 'General purpose',
      state: 'running',
      background: true
    })
    m = reduceChatMessage(m, { type: 'tool-start', tool: step('shell', 'task1') })
    // A step whose starter isn't in this turn shows in the turn's own flow.
    m = reduceChatMessage(m, { type: 'tool-start', tool: step('stray', 'gone') })
    expect(m.segments).toEqual([
      { kind: 'tool', id: 'task1' },
      { kind: 'tool', id: 'stray' }
    ])
    expect(m.tools.map((t) => [t.id, t.parent])).toEqual([
      ['task1', undefined],
      ['shell', 'task1'],
      ['stray', undefined]
    ])
    expect(m.tools[0]).toMatchObject({
      state: 'success',
      agent: { name: 'General purpose', state: 'running', background: true }
    })
    m = reduceChatMessage(m, {
      type: 'agent',
      id: 'task1',
      name: 'General purpose',
      state: 'success',
      background: true
    })
    expect(m.tools[0].agent).toEqual({
      name: 'General purpose',
      state: 'success',
      background: true
    })
  })

  it('settles an agent still working when the turn ends', () => {
    let m = reduceChatMessage(base(), { type: 'tool-start', tool: task })
    m = reduceChatMessage(m, { type: 'tool-end', id: 'task1', state: 'success' })
    m = reduceChatMessage(m, {
      type: 'agent',
      id: 'task1',
      name: 'General purpose',
      state: 'running'
    })
    m = reduceChatMessage(m, { type: 'error', text: 'Stopped' })
    expect(m.tools[0]).toMatchObject({ state: 'success', agent: { state: 'error' } })
  })
})

describe('ChatEventBuffer', () => {
  it('merges consecutive deltas and reasoning, keeping order and the newest tool output', () => {
    const buf = new ChatEventBuffer()
    buf.push('t', { type: 'reasoning', id: 'r', text: 'a' })
    buf.push('t', { type: 'reasoning', id: 'r', text: 'b' })
    buf.push('t', { type: 'tool-output', id: 'x', text: 'one' })
    buf.push('t', { type: 'delta', text: 'Hel' })
    buf.push('t', { type: 'delta', text: 'lo' })
    buf.push('t', { type: 'tool-output', id: 'x', text: 'one two' })
    buf.push('u', { type: 'delta', text: 'other turn' })
    const drained = buf.drain()
    expect(drained.get('t')).toEqual([
      { type: 'reasoning', id: 'r', text: 'ab' },
      { type: 'delta', text: 'Hello' },
      { type: 'tool-output', id: 'x', text: 'one two' }
    ])
    expect(drained.get('u')).toEqual([{ type: 'delta', text: 'other turn' }])
    expect(buf.size).toBe(0)
  })
})

describe('reduceChatMessage supporting items cards', () => {
  const review = (state: SupportingReview['state']): SupportingReview => ({
    id: 'r1',
    kind: 'apply',
    state,
    workspace: { id: 'w', name: 'Finance' },
    items: [
      {
        key: 'k',
        name: 'Sales',
        type: 'SemanticModel',
        folder: 'supporting-items/Sales.SemanticModel',
        change: 'create',
        summary: { tables: 2, columns: 5, measures: 1, relationships: 1, sources: [] },
        state: state === 'done' ? 'done' : 'pending'
      }
    ]
  })

  it('docks a card where it was raised and keeps the latest of it, without moving it', () => {
    let m = reduceChatMessage(base(), { type: 'delta', text: 'Defining the model.' })
    m = reduceChatMessage(m, { type: 'supporting-review', review: review('pending') })
    m = reduceChatMessage(m, { type: 'tool-start', tool: running })
    m = reduceChatMessage(m, { type: 'supporting-review', review: review('done') })
    expect(m.segments).toEqual([
      { kind: 'text', text: 'Defining the model.' },
      { kind: 'supporting', id: 'r1' },
      { kind: 'tool', id: 'x' }
    ])
    expect(m.supportingReviews).toHaveLength(1)
    expect(m.supportingReviews?.[0].state).toBe('done')
  })

  it('keeps cards when a transcript is stored and loaded', () => {
    const segments = [{ kind: 'supporting' as const, id: 'r1' }]
    expect(segmentsFromStorage(segmentsForStorage(segments))).toEqual(segments)
  })
})

describe('chat storage helpers', () => {
  it('caps long reasoning for disk and drops segment kinds this build does not know', () => {
    const long = 'x'.repeat(REASONING_STORE_MAX + 50)
    const stored = segmentsForStorage([
      { kind: 'reasoning', text: long },
      { kind: 'text', text: 'ok' }
    ])
    expect(stored?.[0]).toMatchObject({ kind: 'reasoning' })
    expect(stored?.[0].kind === 'reasoning' && stored[0].text.length).toBe(REASONING_STORE_MAX + 1)
    const short = [{ kind: 'text' as const, text: 'a' }]
    expect(segmentsForStorage(short)).toBe(short)
    const loaded = segmentsFromStorage([
      { kind: 'text', text: 'a' },
      { kind: 'unknown' } as unknown as { kind: 'text'; text: string }
    ])
    expect(loaded).toEqual([{ kind: 'text', text: 'a' }])
  })
})
