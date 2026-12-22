import { existsSync, mkdtempSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { removeTree } from '../../helpers/remove-tree.ts'

const open = (dir: string) => {
  const db = new DatabaseSync(join(dir, 'a.sqlite'))
  db.exec('CREATE TABLE t(x)')
  return db
}

it('删临时目录前先关掉目录下还开着的库，别的目录的库不动', () => {
  const [mine, other] = [mkdtempSync(join(tmpdir(), 'pm-tree-')), mkdtempSync(join(tmpdir(), 'pm-tree-'))]
  const [inside, outside] = [open(mine), open(other)]
  try {
    removeTree(mine)
    expect(existsSync(mine)).toBe(false)
    expect([inside.isOpen, outside.isOpen]).toEqual([false, true])
  } finally {
    removeTree(other)
  }
  expect(outside.isOpen).toBe(false)
})
