/**
 * 会话不在宿主的清单里时，插件按会话标识问宿主它还在不在，答没有才清它的原话记录。
 * 这里核对真实宿主的回答：没有的会话答没有；落了盘的答得出；日志是更新版本写的，清单跳过它，但问它会抛错。不调模型。
 *
 * 只用可擦除的 TypeScript 语法，由宿主进程直接加载（同 verify-plugin.ts）。
 */
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { constants, zstdCompressSync } from 'node:zlib'
import { randomUUID } from 'node:crypto'
import { DialogueStage, verdict, type DialogueCaseDeps } from './dialogue-stage.ts'

export const SESSION_STAT_PHASE = 'session-stat'

interface Snapshot { header: { id: string }; location?: { path?: string } }
interface Persistence {
  list(): Promise<readonly Snapshot[]>
  stat?(id: string): Promise<Snapshot | undefined>
}

/** 比任何宿主写得出的都新的会话格式版本。 */
const FUTURE_VERSION = 999

/**
 * 在一份已落盘的日志旁边另造一个会话，表头那一行是 header；返回造出来的目录。
 * 只写进 dataHome 里面：日志不在那里就抛错，不碰真实的用户目录。
 */
export function plantLog(dataHome: string, storedPath: string, id: string, version: number, header: string): string {
  const project = dirname(dirname(realpathSync(storedPath)))
  const inside = relative(realpathSync(dataHome), project)
  if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) throw new Error('会话日志不在这次用的数据目录里，不造文件')
  const dir = join(project, id)
  mkdirSync(dir)
  const isCompressed = basename(storedPath).endsWith('.zstd')
  const line = Buffer.from(`${header}\n`)
  writeFileSync(join(dir, `session.v${version}.jsonl${isCompressed ? '.zstd' : ''}`),
    isCompressed ? zstdCompressSync(line, { params: { [constants.ZSTD_c_checksumFlag]: 1 } }) : line)
  return dir
}

/** 问一次，把三种回答写成一个词。 */
export async function answerOf(persistence: Pick<Required<Persistence>, 'stat'>, id: string): Promise<{ kind: 'present' | 'absent' | 'threw'; detail: string }> {
  try {
    const found = await persistence.stat(id)
    return found === undefined ? { kind: 'absent', detail: '没有' } : { kind: 'present', detail: `有，会话=${found.header.id}` }
  } catch (error) {
    return { kind: 'threw', detail: `抛错 ${error instanceof Error ? error.name : String(error)}` }
  }
}

export async function runSessionStatCases(deps: DialogueCaseDeps & { dataHome: string }): Promise<void> {
  const { ctx, attempt, observe, mkFolder, hostVersion, dataHome } = deps
  const service = ctx.get('sessionPersistence') as Persistence | undefined
  if (service === undefined) throw new Error('宿主缺 sessionPersistence 服务')
  if (typeof service.stat !== 'function') {
    await attempt('SESSION-STAT', async () => ({ ok: true, skipped: true, detail: `宿主 ${hostVersion} 不能按会话标识查，插件照清单清理` }))
    return
  }
  const persistence = service as Required<Persistence>
  const stage = new DialogueStage(deps)
  const isListed = async (id: string) => (await persistence.list()).some(({ header }) => header.id === id)

  await stage.run('SESSION-STAT-ABSENT', async () => {
    const answer = await answerOf(persistence, randomUUID())
    return verdict([['没有的会话答没有', answer.kind === 'absent', answer.detail]])
  })

  let storedPath: string | undefined
  await stage.run('SESSION-STAT-STORED', async () => {
    const talk = await stage.talk(mkFolder('stat'))
    await talk.say('这场对话落了盘')
    await talk.close()
    const answer = await answerOf(persistence, talk.id)
    storedPath = (await persistence.stat(talk.id))?.location?.path
    return verdict([
      ['清单里有', await isListed(talk.id), '没有列出'],
      ['答得出，而且是它', answer.kind === 'present' && answer.detail.endsWith(talk.id), answer.detail],
    ])
  })

  /** 造一份日志，问一遍，用完删掉。 */
  const planted = async (version: number, header: (id: string) => string) => {
    if (storedPath === undefined) throw new Error('没拿到落盘日志的位置')
    const id = randomUUID()
    const dir = plantLog(dataHome, storedPath, id, version, header(id))
    try {
      return { answer: await answerOf(persistence, id), listed: await isListed(id) }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  await stage.run('SESSION-STAT-UNSUPPORTED', async () => {
    const { answer, listed } = await planted(FUTURE_VERSION, id => JSON.stringify({ type: 'session', version: FUTURE_VERSION, id, createdAt: 1, isSeeded: false, delegationDepth: 0 }))
    return verdict([
      ['清单跳过它、不报错', !listed, '列出来了'],
      ['问它会抛错', answer.kind === 'threw', answer.detail],
    ])
  })
  // 宿主对这种日志也答没有，插件分不出来；宿主改了回答时从这一行看得到
  await stage.run('SESSION-STAT-BROKEN-HEADER', async () => {
    const { answer, listed } = await planted(1, () => '{ 不是 JSON')
    observe('SESSION-STAT-BROKEN-HEADER-ANSWER', answer.detail)
    return verdict([['表头不是 JSON 时清单跳过它、不报错', !listed, '列出来了']])
  })
}
