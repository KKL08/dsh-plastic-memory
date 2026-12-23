import { describe, it, expect } from 'vitest'
import fc from 'fast-check'
import { slugifyName, isReservedFileName, INDEX_FILE } from '../../src/storage/paths.ts'
import { messyName } from '../helpers/messy-name.ts'

describe('slugifyName', () => {
  // INVARIANT: slugifyName is idempotent — slug(slug(x)) === slug(x). The arbitrary
  // targets the 40-char cut: 39 filler chars, one separator (collapsed to '-') and a
  // non-dash tail, so the cut lands exactly on the collapsed dash.
  const boundaryDash = fc
    .tuple(
      fc.constantFrom('a', 'b', 'x', '9', '中'),
      fc.constantFrom(' ', '  ', '/', '\\', ':', '\t'),
      fc.array(fc.constantFrom(...'abcxyz019中文'), { minLength: 1, maxLength: 6 }).map(cs => cs.join('')),
    )
    .map(([fill, sep, tail]) => fill.repeat(39) + sep + tail)
  it('is idempotent, including at the truncation boundary', () => {
    fc.assert(
      fc.property(boundaryDash, name => {
        expect(slugifyName(slugifyName(name))).toBe(slugifyName(name))
      }),
    )
  })

  // INVARIANT: the slug never contains a filesystem-forbidden char or whitespace,
  // is at most 40 chars, and is never empty (falls back to "memory").
  it('produces only safe chars, bounded length, never empty', () => {
    fc.assert(
      fc.property(messyName, name => {
        const slug = slugifyName(name)
        expect(slug.length).toBeGreaterThan(0)
        expect(slug.length).toBeLessThanOrEqual(40)
        expect(slug).not.toMatch(/[/\\:*?"<>|\s]/)
      }),
    )
  })

  // INVARIANT: the slug never starts with "._" or ".#" — the reader silently skips
  // such files when they fail to parse (macOS AppleDouble files, editor locks), so a
  // generated name must never take that shape. Idempotency must survive the fix-up.
  const companionLike = fc
    .tuple(
      fc.constantFrom('', ' ', '-', '/', ' -/'),
      fc.constantFrom('._', '.#'),
      fc.array(fc.constantFrom(...'ab中._#- /'), { maxLength: 50 }).map(cs => cs.join('')),
    )
    .map(([lead, pair, tail]) => lead + pair + tail)
  it('never yields a name the reader treats as a companion file', () => {
    fc.assert(
      fc.property(fc.oneof(companionLike, messyName), name => {
        const slug = slugifyName(name)
        expect(slug).not.toMatch(/^\.[_#]/)
        expect(slugifyName(slug)).toBe(slug)
      }),
    )
  })

  // Not a contract: slugifyName is case-preserving by design (directory/file names keep
  // the user's casing); case-insensitive comparison lives in the rename path
  // (file-table) and in isReservedFileName, which the next block covers.
})

describe('isReservedFileName', () => {
  // INVARIANT: every case variant of the index file name is always reserved.
  const indexCaseVariant = fc
    .tuple(...[...INDEX_FILE].map(ch => fc.constantFrom(ch.toLowerCase(), ch.toUpperCase())))
    .map(chars => chars.join(''))
  it('flags every case variant of the index file name', () => {
    fc.assert(
      fc.property(indexCaseVariant, name => {
        expect(isReservedFileName(name)).toBe(true)
      }),
    )
  })

  // INVARIANT: a name that differs from the index file by more than case (i.e. is
  // not a case variant of it) is never reported reserved.
  it('never flags a name that is not a case variant of the index file', () => {
    fc.assert(
      fc.property(messyName, name => {
        fc.pre(name.toLowerCase() !== INDEX_FILE.toLowerCase())
        expect(isReservedFileName(name)).toBe(false)
      }),
    )
  })
})
