import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll } from 'vitest'
import { ruleId } from '../../src/governance/instruction-rules.ts'
import type { ReadInstructions } from '../../src/governance/instructions.ts'
import { GLOBAL_SCOPE_KEY, scopeKey } from '../../src/scope.ts'
import { layeredInstructions, withRenderedInstructions } from './instructions.ts'

/** 清单里的一份来源：发现路径、层、显示名；read 给 unread 时按读不出列出，keeper 给出时是被去重的那份。 */
export interface ListedFile { layer: string; file: string; path: string; read?: 'ok' | 'unread'; keeper?: string }

/**
 * 按真实磁盘内容现读的清单（发现结果写死，内容每次调用都重读）：全局作用域只列全局层，项目作用域列全局层加这个项目。
 * 读不出的文件内容按空串给切分（清单里照样标 unread）。
 */
export function listingOf(files: () => readonly ListedFile[]): ReadInstructions {
  return withRenderedInstructions(async scope => {
    const key = scopeKey(scope)
    const picked = files().filter(f => f.layer === GLOBAL_SCOPE_KEY || f.layer === key)
    if (picked.length === 0) return { kind: 'none' }
    return layeredInstructions(await Promise.all(picked.map(async f => ({
      ...f, text: f.read === 'unread' ? '' : await readFile(f.path, 'utf8').catch(() => ''),
    }))))
  })
}

// 有的夹具在收集用例时就建项目，统一等测试文件跑完再删。
const roots: string[] = []
afterAll(async () => {
  await Promise.all(roots.map(root => rm(root, { recursive: true, force: true })))
})

/** 一个临时项目目录和它的 AGENTS.md：写入给定原文，清单里列这一份（项目层）。 */
export async function projectFile(text: string | Buffer, name = 'AGENTS.md') {
  const root = await mkdtemp(join(tmpdir(), 'pm-rule-edit-'))
  roots.push(root)
  const project = join(root, 'project')
  await mkdir(project)
  const path = join(project, name)
  await writeFile(path, text)
  const listed: ListedFile[] = [{ layer: project, file: name, path }]
  return { root, project, path, listed, read: listingOf(() => listed), target: (rule: string) => ({ layer: project, file: name, ruleId: ruleId(rule), path }) }
}
