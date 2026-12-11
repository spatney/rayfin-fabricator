import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useTrainingRatings } from './trainingRatings'

function installApi(ratings: Record<string, string>[], recorded = true) {
  const list = vi.fn()
  for (const r of ratings) list.mockResolvedValueOnce(r)
  list.mockResolvedValue(ratings[ratings.length - 1] ?? {})
  const rate = vi.fn(() => Promise.resolve(recorded))
  ;(window as unknown as { api: unknown }).api = { training: { ratings: list, rate } }
  return { list, rate }
}

afterEach(() => {
  vi.useRealTimers()
  delete (window as unknown as { api?: unknown }).api
})

describe('useTrainingRatings', () => {
  it('reads nothing while the experiment is off', async () => {
    const api = installApi([{ t1: '' }])
    const { result } = renderHook(() => useTrainingRatings('p1', false, false))
    await act(async () => {})
    expect(api.list).not.toHaveBeenCalled()
    expect(result.current.ratings).toEqual({})
  })

  it('reads the chat’s recorded turns again after a turn ends, when it has been recorded', async () => {
    vi.useFakeTimers()
    const api = installApi([{ t1: 'good' }, { t1: 'good', t2: '' }])
    const { result, rerender } = renderHook(
      ({ sending }) => useTrainingRatings('p1', true, sending),
      {
        initialProps: { sending: false }
      }
    )
    await act(async () => {})
    expect(result.current.ratings).toEqual({ t1: 'good' })

    rerender({ sending: true })
    rerender({ sending: false })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600)
    })
    expect(api.list).toHaveBeenCalledTimes(2)
    expect(result.current.ratings).toEqual({ t1: 'good', t2: '' })
  })

  it('shows a rating at once, and reads the list again when the turn wasn’t recorded', async () => {
    const api = installApi([{ t1: '' }, {}], false)
    const { result } = renderHook(() => useTrainingRatings('p1', true, false))
    await act(async () => {})
    act(() => result.current.rate('t1', 'bad'))
    expect(result.current.ratings).toEqual({ t1: 'bad' })
    await act(async () => {})
    expect(api.rate).toHaveBeenCalledWith('p1', 't1', 'bad')
    expect(result.current.ratings).toEqual({})
  })
})
