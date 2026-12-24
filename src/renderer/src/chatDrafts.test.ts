import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatDrafts } from './chatDrafts'

beforeEach(() => {
  localStorage.clear()
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  localStorage.clear()
})

describe('ChatDrafts', () => {
  it('keeps what’s typed in each project after Fabricator closes, saved once typing stops', () => {
    const drafts = new ChatDrafts()
    drafts.write('p1', 'Add a ch')
    drafts.write('p1', 'Add a chart')
    expect(drafts.read('p1')).toBe('Add a chart')
    expect(new ChatDrafts().read('p1')).toBe('')

    vi.advanceTimersByTime(1000)
    const reopened = new ChatDrafts()
    expect(reopened.read('p1')).toBe('Add a chart')
    expect(reopened.read('p2')).toBe('')
  })

  it('saves at once when Fabricator closes, and forgets a message that was sent', () => {
    const drafts = new ChatDrafts()
    drafts.write('p1', 'Add a chart')
    drafts.flush()
    expect(new ChatDrafts().read('p1')).toBe('Add a chart')

    drafts.write('p1', '')
    drafts.flush()
    expect(localStorage.length).toBe(0)
  })
})
