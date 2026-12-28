import { expect, onTestFinished } from 'vitest'
import { unlistedDialogue } from '../../../helpers/unlisted-dialogue.ts'
import type { UnreadableEntry } from './entry.ts'

// 原话记录按宿主的会话清单清理：清单会跳过日志表头读不出的会话，少了一个不能当成它没了。

export const DIALOGUE_RECORD_ENTRIES: UnreadableEntry[] = [
  {
    entry: '对账时清掉宿主那边已经没有的会话的原话记录', fault: '日志的表头读不出，宿主的会话清单跳过了它',
    async run() {
      const w = await unlistedDialogue({ stat: async () => { throw new Error('unsupported session format') } })
      onTestFinished(() => w.close())
      await w.reconcile()
      w.unlist('old')
      const left = await w.reconcile()
      return {
        isHit: w.asked.includes('old'),
        expectKept: async () => { expect(left).toEqual(['cur', 'old']) },
        expectReported: () => { expect(w.warnings).toContainEqual(expect.stringContaining('原话记录先留着')) },
        after: { redone: async () => {
          w.answer(async () => undefined)
          expect(await w.reconcile()).toEqual(['cur'])
        } },
      }
    },
  },
]
