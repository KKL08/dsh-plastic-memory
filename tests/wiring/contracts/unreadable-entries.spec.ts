import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerPluginCleanup } from '../../helpers/plugin-host.ts'
import { clearReadFaults } from '../../helpers/read-faults.ts'
import { CHECKUP_ENTRIES } from './unreadable-entries/checkup.ts'
import { DIALOGUE_RECORD_ENTRIES } from './unreadable-entries/dialogue-records.ts'
import { DREAM_RESTORE_ENTRIES } from './unreadable-entries/dream-restores.ts'
import type { UnreadableEntry } from './unreadable-entries/entry.ts'
import { HISTORY_VERSION_ENTRIES } from './unreadable-entries/history-versions.ts'
import { LEDGER_ENTRIES } from './unreadable-entries/ledger.ts'
import { LEDGER_CLEANUP_ENTRIES } from './unreadable-entries/ledger-cleanup.ts'
import { MEMORY_FILE_ENTRIES } from './unreadable-entries/memory-files.ts'
import { OPEN_GROUP_ENTRIES } from './unreadable-entries/open-groups.ts'
import { PROJECT_ENTRIES } from './unreadable-entries/projects.ts'
import { RULING_AND_MOVE_ENTRIES } from './unreadable-entries/rulings-and-moves.ts'
import { SETTLING_ENTRIES } from './unreadable-entries/settling.ts'
import { SIDE_TABLE_ENTRIES } from './unreadable-entries/side-tables.ts'

// 破坏性入口的登记表：会删、清、盖、迁、写完成标记的入口，读不出时一律不动读不出的那份、说清没做全。
// 新增或改动这样的入口时，在 unreadable-entries/ 下对应的文件里加一行；断言由每一行自己写，这里只管每一行都断言齐。
vi.mock('node:fs/promises', async importOriginal => (await import('../../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const ENTRIES: UnreadableEntry[] = [
  ...SIDE_TABLE_ENTRIES, ...LEDGER_ENTRIES, ...OPEN_GROUP_ENTRIES, ...MEMORY_FILE_ENTRIES, ...HISTORY_VERSION_ENTRIES, ...CHECKUP_ENTRIES,
  ...RULING_AND_MOVE_ENTRIES,
  ...SETTLING_ENTRIES, ...LEDGER_CLEANUP_ENTRIES,
  ...DREAM_RESTORE_ENTRIES,
  ...PROJECT_ENTRIES,
  ...DIALOGUE_RECORD_ENTRIES,
]

registerPluginCleanup()

let logged: string[]
beforeEach(() => {
  logged = []
  for (const level of ['warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logged.push(args.map(String).join(' ')) })
})
afterEach(async () => {
  vi.restoreAllMocks()
  await clearReadFaults()
})

describe.each(ENTRIES)('$entry，$fault', ({ run }) => {
  const hit = async () => {
    const outcome = await run(() => logged)
    expect(outcome.isHit).toBe(true)
    return outcome
  }

  it('读不出的那份没删、没清、没盖', async () => {
    await (await hit()).expectKept()
  })

  it('说了没做全', async () => {
    await (await hit()).expectReported()
  })

  it('能重做的恢复可读后再调就做了，不能重做的其余照做了', async () => {
    const { after, expectKept } = await hit()
    if ('rest' in after) return after.rest()
    await expectKept()
    await after.redone()
  })
})

it('同一个入口、同一种读不出只登记一行', () => {
  const names = ENTRIES.map(e => `${e.entry}，${e.fault}`)
  expect(names.filter((name, i) => names.indexOf(name) !== i)).toEqual([])
})
