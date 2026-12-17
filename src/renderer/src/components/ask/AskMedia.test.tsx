import { describe, expect, it } from 'vitest'
import { niceTicks } from './AskChart'
import { lyricsOf, parseDelimited } from './AskMedia'

describe('Ask media', () => {
  it('reads CSV with quoted fields, and stops at the rows it shows', () => {
    const csv = 'name,notes\r\n"Contoso, Ltd","said ""yes""\nthen left"\nFabrikam,\n'
    expect(parseDelimited(csv, ',', 10)).toEqual([
      ['name', 'notes'],
      ['Contoso, Ltd', 'said "yes"\nthen left'],
      ['Fabrikam', '']
    ])
    expect(parseDelimited('a\tb\nc\td\ne\tf', '\t', 2)).toEqual([
      ['a', 'b'],
      ['c', 'd']
    ])
  })

  it('shows lyrics without their timings and tags', () => {
    const lrc =
      '[ar:Rayfin Beats]\n[ti:Neon Nights]\n[00:12.50]City lights\n[00:15.00][01:02.10]Neon nights\n\n\n\n[00:20]'
    expect(lyricsOf(lrc)).toBe('City lights\nNeon nights')
  })

  it('marks a chart’s axis at round numbers past its values', () => {
    expect(niceTicks(0, 97)).toEqual([0, 20, 40, 60, 80, 100])
    expect(niceTicks(-3, 12)).toEqual([-5, 0, 5, 10, 15])
    expect(niceTicks(0.12, 0.31)).toEqual([0.1, 0.15, 0.2, 0.25, 0.3, 0.35])
    expect(niceTicks(5, 5).length).toBeGreaterThan(1)
    expect(niceTicks(Infinity, -Infinity)).toEqual([0, 1])
  })
})
