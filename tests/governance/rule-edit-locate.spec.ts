import { chmod, link, mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ruleId } from '../../src/governance/instruction-rules.ts'
import { locateRuleLine } from '../../src/governance/rule-edit.ts'
import { listingOf, projectFile, type ListedFile } from '../helpers/rule-edit-world.ts'

const RULE = '- 用 pnpm 安装依赖'

describe('定位能改的一句', () => {
  it.each([
    ['普通行', '# 包管理\n\n用 pnpm 安装依赖\n', '用 pnpm 安装依赖', '', '用 pnpm 安装依赖', ''],
    ['列表项', '- 先跑测试\n- 用 pnpm 安装依赖\n', '- 用 pnpm 安装依赖', '- ', '用 pnpm 安装依赖', ''],
    ['空格缩进的列表项', '- 外层\n  - 用 pnpm 安装依赖\n', '  - 用 pnpm 安装依赖', '  - ', '用 pnpm 安装依赖', ''],
    ['有序列表项', '1. 先跑测试\n2) 用 pnpm 安装依赖\n', '2) 用 pnpm 安装依赖', '2) ', '用 pnpm 安装依赖', ''],
    ['行尾带两个空格', '- 用 pnpm 安装依赖  \n- 别的\n', '- 用 pnpm 安装依赖  ', '- ', '用 pnpm 安装依赖', '  '],
    ['CRLF 文件', '# 标题\r\n\r\n- 用 pnpm 安装依赖\r\n- 别的\r\n', '- 用 pnpm 安装依赖', '- ', '用 pnpm 安装依赖', ''],
    ['混合换行', '- 别的\r- 用 pnpm 安装依赖\r\n- 第三\n', '- 用 pnpm 安装依赖', '- ', '用 pnpm 安装依赖', ''],
    ['带 BOM 的文件的首行', '﻿- 用 pnpm 安装依赖\n- 别的\n', '- 用 pnpm 安装依赖', '- ', '用 pnpm 安装依赖', ''],
    ['最后一行没有换行', '- 别的\n- 用 pnpm 安装依赖', '- 用 pnpm 安装依赖', '- ', '用 pnpm 安装依赖', ''],
  ])('%s能改，前缀、正文、尾部按原文切开', async (_, text, line, prefix, body, tail) => {
    const w = await projectFile(text)
    const got = await locateRuleLine(w.read, w.target(line))
    expect(got).toMatchObject({ beforeLine: line, prefix, body, tail, realPath: expect.stringContaining('AGENTS.md') })
  })

  it.each(['AGENTS.md', 'CLAUDE.md', 'AGENTS.local.md', 'CLAUDE.local.md'])('项目层的 %s 能改', async (name) => {
    const w = await projectFile(`${RULE}\n`, name)
    expect(await locateRuleLine(w.read, w.target(RULE))).toMatchObject({ file: name, beforeLine: RULE, lineIndex: 0 })
  })

  it('全局层的两份 AGENTS.md 各自按发现路径定位', async () => {
    const w = await projectFile('- 别的\n')
    const a = join(w.root, 'home-a', 'AGENTS.md')
    const b = join(w.root, 'home-b', 'AGENTS.md')
    await mkdir(join(w.root, 'home-a'))
    await mkdir(join(w.root, 'home-b'))
    await writeFile(a, `${RULE}\n`)
    await writeFile(b, '- 第二份\n')
    const read = listingOf(() => [{ layer: 'global', file: '~/.dsh/AGENTS.md', path: a }, { layer: 'global', file: '~/.agents/AGENTS.md', path: b }])
    expect(await locateRuleLine(read, { layer: 'global', file: '~/.dsh/AGENTS.md', ruleId: ruleId(RULE), path: a })).toMatchObject({ discoveredPath: a, beforeLine: RULE })
    expect(await locateRuleLine(read, { layer: 'global', file: '~/.agents/AGENTS.md', ruleId: ruleId('- 第二份'), path: b })).toMatchObject({ discoveredPath: b })
  })

  it('发现路径指向清单外普通文件的软链接可以改，真实路径单独记下', async () => {
    const w = await projectFile('占位\n')
    const real = join(w.root, 'elsewhere.md')
    await writeFile(real, `${RULE}\n`)
    const linkPath = join(w.project, 'CLAUDE.md')
    await symlink(real, linkPath)
    const read = listingOf(() => [{ layer: w.project, file: 'CLAUDE.md', path: linkPath }])
    expect(await locateRuleLine(read, { layer: w.project, file: 'CLAUDE.md', ruleId: ruleId(RULE), path: linkPath }))
      .toMatchObject({ discoveredPath: linkPath, realPath: expect.stringMatching(/elsewhere\.md$/) })
  })
})

describe('不能改的一句', () => {
  it('来源的发现路径和条目记下的不一致', async () => {
    const w = await projectFile(`${RULE}\n`)
    expect(await locateRuleLine(w.read, { ...w.target(RULE), path: join(w.project, 'other', 'AGENTS.md') })).toEqual({ ok: false, reason: 'source-unavailable' })
    expect(await locateRuleLine(w.read, { ...w.target(RULE), path: undefined })).toEqual({ ok: false, reason: 'source-unavailable' })
  })

  it('目标没读全、是被去重的那份、这一层取不到', async () => {
    const w = await projectFile(`${RULE}\n`)
    const as = (extra: Partial<ListedFile>) => listingOf(() => [{ ...w.listed[0]!, ...extra }])
    expect(await locateRuleLine(as({ read: 'unread' }), w.target(RULE))).toEqual({ ok: false, reason: 'source-unavailable' })
    expect(await locateRuleLine(as({ keeper: 'CLAUDE.md' }), w.target(RULE))).toEqual({ ok: false, reason: 'source-unavailable' })
    expect(await locateRuleLine(listingOf(() => []), w.target(RULE))).toEqual({ ok: false, reason: 'source-unavailable' })
  })

  it('目标可读而同一层另一来源读不出时不能改，别的层读不出不影响', async () => {
    const w = await projectFile(`${RULE}\n`)
    const sameLayer = listingOf(() => [...w.listed, { layer: w.project, file: 'CLAUDE.md', path: join(w.project, 'CLAUDE.md'), read: 'unread' }])
    expect(await locateRuleLine(sameLayer, w.target(RULE))).toEqual({ ok: false, reason: 'layer-incomplete' })
    const otherLayer = listingOf(() => [{ layer: 'global', file: 'AGENTS.md', path: join(w.root, 'AGENTS.md'), read: 'unread' }, ...w.listed])
    expect(await locateRuleLine(otherLayer, w.target(RULE))).toMatchObject({ beforeLine: RULE })
  })

  it('硬链接、属主只读、不是合法 UTF-8、超过 1 MiB 的文件', async () => {
    const linked = await projectFile(`${RULE}\n`)
    await link(linked.path, join(linked.root, 'twin.md'))
    expect(await locateRuleLine(linked.read, linked.target(RULE))).toEqual({ ok: false, reason: 'file-unsupported' })
    const readonly = await projectFile(`${RULE}\n`)
    await chmod(readonly.path, 0o444)
    expect(await locateRuleLine(readonly.read, readonly.target(RULE))).toEqual({ ok: false, reason: 'file-unsupported' })
    const broken = await projectFile(Buffer.concat([Buffer.from(`${RULE}\n`), Buffer.from([0xff, 0xfe])]))
    expect(await locateRuleLine(broken.read, broken.target(RULE))).toEqual({ ok: false, reason: 'file-unsupported' })
    const big = await projectFile(`${RULE}\n\n${'长'.repeat(400_000)}\n`)
    expect(await locateRuleLine(big.read, big.target(RULE))).toEqual({ ok: false, reason: 'file-unsupported' })
  })

  it.each([
    ['归一后重复的两块', '- ABC rule\n+ abc   RULE\n', '- ABC rule', 'rule-not-unique'],
    ['文件里没有这条规则', '- 别的\n', RULE, 'rule-not-unique'],
    ['围栏里的一行', '```\n- 用 pnpm\n```\n', '```\n- 用 pnpm\n```', 'structure-unsupported'],
    ['跨两行的段落', '第一行\n第二行\n', '第一行\n第二行', 'structure-unsupported'],
    ['表格里的一行', '| a | b |\n', '| a | b |', 'structure-unsupported'],
    ['下划线标题的文字行', '\n标题文字\n---\n- 别的\n', '标题文字', 'structure-unsupported'],
    ['下划线标题（等号）的文字行', '\n标题文字\n===\n', '标题文字\n===', 'structure-unsupported'],
    ['跨行 HTML 注释里的一行', '<!--\n\n注释里的一句\n\n-->\n', '注释里的一句', 'structure-unsupported'],
    ['四个空格开头的普通行', '- 别的\n\n    缩进的一句\n', '    缩进的一句', 'structure-unsupported'],
    ['空行之后四个空格开头的列表项（缩进代码块里的一行）', '- 别的\n\n    - 缩进的一句\n', '    - 缩进的一句', 'structure-unsupported'],
    ['引用', '> 引用里的一句\n', '> 引用里的一句', 'structure-unsupported'],
    ['托管区块里', '- 别的\n<!-- dsh-memory:start -->\n- 托管的一句\n<!-- dsh-memory:end -->\n', '- 托管的一句', 'structure-unsupported'],
    ['正文含连续空格', '- Keep  two spaces\n', '- Keep  two spaces', 'text-unsupported'],
    ['正文含制表符', '- 用\tpnpm\n', '- 用\tpnpm', 'text-unsupported'],
    ['制表符缩进', '- 外层\n\n\t- 用 pnpm\n', '\t- 用 pnpm', 'text-unsupported'],
    ['尾部带制表符', '- 用 pnpm\t\n', '- 用 pnpm\t', 'text-unsupported'],
    ['正文带别的控制字符', '- 用\u0007pnpm\n', '- 用\u0007pnpm', 'text-unsupported'],
    ['正文带零宽空格', '- 用\u200Bpnpm\n', '- 用\u200Bpnpm', 'text-unsupported'],
    ['正文带双向控制符', '- 用 \u202Epnpm\n', '- 用 \u202Epnpm', 'text-unsupported'],
    ['正文带软连字符', '- 用 pn\u00ADpm\n', '- 用 pn\u00ADpm', 'text-unsupported'],
    ['正文带词连接符', '- 用 pn\u2060pm\n', '- 用 pn\u2060pm', 'text-unsupported'],
    ['行内出现 BOM', '- 别的\n- 用 \uFEFFpnpm\n', '- 用 \uFEFFpnpm', 'text-unsupported'],
    ['正文带尖括号', '- Use Array<string>\n', '- Use Array<string>', 'text-unsupported'],
    ['全角列表符号', '－ 用 pnpm\n', '－ 用 pnpm', 'text-unsupported'],
    ['目标行属于跨行密钥', '- 认证头写 Bearer\n\nabcdefghijklmnopqrstuvwxyz0123\n', 'abcdefghijklmnopqrstuvwxyz0123', 'text-unsupported'],
    ['跨行密钥的起始行', '- 认证头写 Bearer\n\nabcdefghijklmnopqrstuvwxyz0123\n', '- 认证头写 Bearer', 'text-unsupported'],
  ])('%s', async (_, text, rule, reason) => {
    const w = await projectFile(text)
    expect(await locateRuleLine(w.read, w.target(rule))).toEqual({ ok: false, reason })
  })

  it('规则号对不上：期望整行在文件里也不按它找', async () => {
    const w = await projectFile(`# 包管理\n\n${RULE}\n`)
    expect(await locateRuleLine(w.read, { ...w.target(RULE), ruleId: ruleId('- 用 yarn 安装依赖') }, { line: RULE, headings: ['包管理'] })).toEqual({ ok: false, reason: 'rule-not-unique' })
  })

  it('期望整行不符、只改了标题时期望标题路径不符', async () => {
    const w = await projectFile(`# 包管理\n\n${RULE}\n`)
    expect(await locateRuleLine(w.read, w.target(RULE), { line: `${RULE} ` })).toEqual({ ok: false, reason: 'line-changed' })
    expect(await locateRuleLine(w.read, w.target(RULE), { line: RULE, headings: ['包管理'] })).toMatchObject({ beforeLine: RULE, headings: ['包管理'] })
    await writeFile(w.path, `# 依赖\n\n${RULE}\n`)
    expect(await locateRuleLine(w.read, w.target(RULE), { line: RULE, headings: ['包管理'] })).toEqual({ ok: false, reason: 'line-changed' })
  })
})
