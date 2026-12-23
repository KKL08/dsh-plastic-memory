import { describe, it, expect } from 'vitest'
import fc from 'fast-check'
import { expandQueryTerms } from '../../src/text.ts'
import { messyName } from '../helpers/messy-name.ts'

// One contiguous run of Han chars in slugifyName's CJK range (U+4E00..U+9FFF).
const cjkRun = fc
  .array(
    fc.integer({ min: 0x4e00, max: 0x9fff }).map(c => String.fromCodePoint(c)),
    { minLength: 2, maxLength: 8 },
  )
  .map(cs => cs.join(''))

describe('expandQueryTerms', () => {
  // INVARIANT: every emitted term is non-empty.
  it('emits only non-empty terms', () => {
    fc.assert(
      fc.property(messyName, kw => {
        for (const term of expandQueryTerms(kw)) expect(term.length).toBeGreaterThan(0)
      }),
    )
  })

  // INVARIANT: for a contiguous CJK query, every adjacent bigram of the input appears.
  it('covers every adjacent bigram of a contiguous CJK query', () => {
    fc.assert(
      fc.property(cjkRun, run => {
        const terms = new Set(expandQueryTerms(run))
        const chars = [...run]
        for (let i = 0; i < chars.length - 1; i++) {
          expect(terms.has(chars[i] + chars[i + 1])).toBe(true)
        }
      }),
    )
  })
})
