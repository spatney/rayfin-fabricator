import { act, cleanup, renderHook } from '@testing-library/react'
import type { SupportingFabricState, SupportingListedItem } from '@shared/ipc'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearFabricInfo } from './fabricInfo'
import { useSupportingStates } from './useSupportingStates'

const items: SupportingListedItem[] = [
  {
    key: 'n1',
    folder: 'Load.Notebook',
    name: 'Load',
    type: 'Notebook',
    status: 'applied',
    itemId: 'n'
  }
]
const answer = (state: Partial<SupportingFabricState>): SupportingFabricState[] => [
  { key: 'n1', exists: true, needsSignIn: false, ...state }
]
const minutes = (count: number): Promise<void> =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(count * 60_000)
  })

describe('how supporting items stand in Fabric, while a view is open', () => {
  const fabric = vi.fn<() => Promise<SupportingFabricState[]>>()
  beforeEach(() => {
    vi.useFakeTimers()
    fabric.mockReset()
    vi.stubGlobal('api', { supportingItems: { fabric } })
  })
  afterEach(() => {
    cleanup()
    clearFabricInfo()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('asks every minute while a run is going, then once in a while', async () => {
    fabric.mockResolvedValue(answer({ run: 'running' }))
    const { result, unmount } = renderHook(() => useSupportingStates('p1', items))
    expect(result.current).toBeUndefined()
    await minutes(0)
    expect(result.current?.get('n1')?.run).toBe('running')
    fabric.mockResolvedValue(answer({ run: 'succeeded' }))
    await minutes(1.5)
    expect(result.current?.get('n1')?.run).toBe('succeeded')
    expect(fabric).toHaveBeenCalledTimes(2)
    await minutes(3)
    expect(fabric).toHaveBeenCalledTimes(2)
    await minutes(3)
    expect(fabric).toHaveBeenCalledTimes(3)
    unmount()
    await minutes(30)
    expect(fabric).toHaveBeenCalledTimes(3)
  })

  it('asks again a minute after it opens, for what was just approved, and only while in sight', async () => {
    fabric.mockResolvedValue(answer({ run: 'succeeded' }))
    // The first answer takes a while.
    fabric.mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(resolve, 40_000, answer({ run: 'succeeded' })))
    )
    const { rerender } = renderHook(({ visible }) => useSupportingStates('p1', items, visible), {
      initialProps: { visible: true }
    })
    await minutes(0.7)
    expect(fabric).toHaveBeenCalledTimes(1)
    await minutes(1.5)
    expect(fabric).toHaveBeenCalledTimes(2)
    // Home covers the project.
    rerender({ visible: false })
    await minutes(30)
    expect(fabric).toHaveBeenCalledTimes(2)
    rerender({ visible: true })
    await minutes(0)
    expect(fabric).toHaveBeenCalledTimes(3)
  })

  it('shows what Fabric last said while it asks again, once at a time', async () => {
    fabric.mockResolvedValueOnce(answer({ run: 'succeeded' }))
    const first = renderHook(() => useSupportingStates('p1', items))
    await minutes(0)
    first.unmount()
    await minutes(0.5)
    let say: (states: SupportingFabricState[]) => void = () => {}
    fabric.mockImplementation(() => new Promise((resolve) => (say = resolve)))
    const { result } = renderHook(() => useSupportingStates('p1', items))
    expect(result.current?.get('n1')?.run).toBe('succeeded')
    // It's slow to answer, and another view opens meanwhile.
    await minutes(10)
    const listed = [...items]
    renderHook(() => useSupportingStates('p1', listed))
    await minutes(10)
    expect(fabric).toHaveBeenCalledTimes(2)
    await act(async () => say(answer({ run: 'running' })))
    expect(result.current?.get('n1')?.run).toBe('running')
  })

  it('keeps what Fabric said when it can’t say again, and waits while the window is hidden', async () => {
    fabric.mockResolvedValueOnce(answer({ run: 'running' })).mockRejectedValue(new Error('offline'))
    const { result } = renderHook(() => useSupportingStates('p1', items))
    await minutes(1.5)
    expect(fabric).toHaveBeenCalledTimes(2)
    expect(result.current?.get('n1')?.run).toBe('running')
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    await minutes(30)
    expect(fabric).toHaveBeenCalledTimes(2)
    hidden.mockReturnValue(false)
    await minutes(0.5)
    expect(fabric).toHaveBeenCalledTimes(3)
  })
})
