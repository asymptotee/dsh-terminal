/** Compact token and context formatting: the M tier and its unit-carry edge. */

import { describe, expect, it } from 'vitest'
import { compactTokens, formatContext } from '../../src/view/text-helpers.ts'

describe('compactTokens', () => {
  it('keeps raw values below a thousand', () => {
    expect(compactTokens(0)).toBe('0')
    expect(compactTokens(999)).toBe('999')
  })

  it('formats thousands with one decimal', () => {
    expect(compactTokens(63_000)).toBe('63k')
    expect(compactTokens(786_400)).toBe('786.4k')
  })

  it('promotes millions to M with one trimmed decimal', () => {
    expect(compactTokens(1_000_000)).toBe('1M')
    expect(compactTokens(1_048_576)).toBe('1M')
    expect(compactTokens(1_250_000)).toBe('1.3M')
  })

  it('carries a thousand that rounds to 1000k into 1M', () => {
    expect(compactTokens(999_950)).toBe('1M')
    expect(compactTokens(999_000)).toBe('999k')
  })
})

describe('formatContext', () => {
  it('shows the 1,048,576-token window as 1M with the raw fraction', () => {
    expect(formatContext({ used: 0, window: 1_048_576 })).toBe('0/1M (0%)')
    expect(formatContext({ used: 7_177, window: 1_048_576 })).toBe('7.2k/1M (1%)')
  })

  it('keeps sub-million windows in k', () => {
    expect(formatContext({ used: 63_000, window: 786_400 })).toBe('63k/786.4k (8%)')
  })
})
