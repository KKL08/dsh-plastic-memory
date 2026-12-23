import { describe, expect, it } from 'vitest'
import { composeRuleEdit, locateRuleLine, type RuleLine } from '../../src/governance/rule-edit.ts'
import { projectFile } from '../helpers/rule-edit-world.ts'

const RULE = '- 用 npm 安装依赖'

async function located(text: string, rule = RULE): Promise<RuleLine> {
  const w = await projectFile(text)
  const got = await locateRuleLine(w.read, w.target(rule))
  if ('ok' in got) throw new Error(`定位失败：${got.reason}`)
  return got
}

describe('改后的一句', () => {
  it('改后一行 = 原前缀 + 新正文 + 原尾部', async () => {
    const line = await located(`# 包管理\n\n  ${RULE}  \n`, `  ${RULE}  `)
    expect(composeRuleEdit(line, '用 pnpm 安装依赖')).toMatchObject({ afterLine: '  - 用 pnpm 安装依赖  ', beforeLine: `  ${RULE}  ` })
  })

  it.each([
    ['空串', ''],
    ['含换行', '用 pnpm\n安装'],
    ['含制表符', '用\tpnpm'],
    ['含别的控制字符', '用\u0007pnpm'],
    ['孤立代理项', '用 pnpm \uD800'],
    ['零宽空格', '用\u200Bpnpm'],
    ['双向控制符', '用 \u202Epnpm'],
    ['软连字符', '用 pn\u00ADpm'],
    ['词连接符', '用 pn\u2060pm'],
    ['行内 BOM', '用 \uFEFFpnpm'],
    ['首尾有空白', ' 用 pnpm'],
    ['超过 2000 字节', '长'.repeat(700)],
    ['托管区块标记', '用 pnpm <!-- dsh-memory:start -->'],
    ['遮盖占位', '用 pnpm [已隐藏]'],
    ['整理后会变（连续空格）', '用  pnpm'],
    ['整理后会变（尖括号）', '用 Array<string>'],
    ['改成标题', '# 用 pnpm'],
    ['改成引用', '> 用 pnpm'],
    ['改成表格行', '| 用 pnpm |'],
    ['改成围栏起始', '```ts'],
    ['改成波浪围栏起始', '~~~'],
    ['改成分隔线', '- - -'],
    ['改成星号分隔线', '***'],
    ['只由等号组成（下划线标题的下划线）', '==='],
    ['含竖线', '用 pnpm | 安装依赖'],
    ['带列表符号', '- 用 pnpm'],
    ['带全角列表符号', '－ 用 pnpm'],
    ['带有序列表符号', '1. 用 pnpm'],
    ['和原来相同', '用 npm 安装依赖'],
  ])('%s不合格', async (_, replacement) => {
    expect(composeRuleEdit(await located(`${RULE}\n`), replacement)).toEqual({ ok: false, reason: 'replacement-invalid' })
  })

  it('下一行是表格分隔行时改成带竖线的一句会变成表头：不合格', async () => {
    const line = await located('用 npm 安装依赖\n| --- | --- |\n', '用 npm 安装依赖')
    expect(composeRuleEdit(line, 'npm | pnpm')).toEqual({ ok: false, reason: 'replacement-invalid' })
  })

  it('HTML 注释开头不合格', async () => {
    // 尖括号先被整理函数换掉；换成全角之前的写法同样不合格
    expect(composeRuleEdit(await located(`${RULE}\n`), '<!-- 用 pnpm -->')).toEqual({ ok: false, reason: 'replacement-invalid' })
  })

  it('新行和别的行逐字相同不合格', async () => {
    expect(composeRuleEdit(await located(`${RULE}\n- 用 pnpm 安装依赖x\n- 用 pnpm 安装依赖\n`), '用 pnpm 安装依赖')).toEqual({ ok: false, reason: 'replacement-invalid' })
  })

  it('新行和围栏里的一行逐字相同也不合格（规则号不同，撤销时会找到两处）', async () => {
    expect(composeRuleEdit(await located(`${RULE}\n\n\`\`\`\n- 用 pnpm 安装依赖\n\`\`\`\n`), '用 pnpm 安装依赖')).toEqual({ ok: false, reason: 'replacement-invalid' })
  })

  it('新块的规则号和别的块重复不合格', async () => {
    expect(composeRuleEdit(await located(`${RULE}\n\nUse PNPM\n`), 'use   pnpm'.replace(/\s+/g, ' '))).toEqual({ ok: false, reason: 'replacement-invalid' })
  })

  it('候选全文越过 1 MiB 不合格', async () => {
    const filler = 'a'.repeat(1024 * 1024 - 40)
    const line = await located(`${RULE}\n\n${filler}\n`)
    expect(composeRuleEdit(line, `用 pnpm 安装依赖${'x'.repeat(60)}`)).toEqual({ ok: false, reason: 'replacement-invalid' })
  })

  describe('不新增密钥命中', () => {
    const token = 'abcdefghijklmnopqrstuvwxyz0123'
    it('上面隔了三行空行是 Bearer，把这一行换成一串长字母数字，跨行形成密钥', async () => {
      const line = await located('- 请求头带 Bearer\n\n\n\n用 npm 安装依赖\n', '用 npm 安装依赖')
      expect(composeRuleEdit(line, token)).toEqual({ ok: false, reason: 'replacement-invalid' })
    })

    it('已有一处同类密钥时再加第二处', async () => {
      const line = await located(`- 示例 Bearer ${token}\n\n${RULE}\n`, RULE)
      expect(composeRuleEdit(line, `调用时带 Bearer ${token}x`)).toEqual({ ok: false, reason: 'replacement-invalid' })
    })

    it('文件里已有一处同类密钥，这一行再和上面的 Bearer 跨行形成第二处', async () => {
      const line = await located(`- 示例 Bearer ${token}\n\n- 请求头带 Bearer\n\n\n\n用 npm 安装依赖\n`, '用 npm 安装依赖')
      expect(composeRuleEdit(line, token)).toEqual({ ok: false, reason: 'replacement-invalid' })
    })

    it('标签和值相隔超过两行', async () => {
      const line = await located('- api_key =\n\n\n\n用 npm 安装依赖\n', '用 npm 安装依赖')
      expect(composeRuleEdit(line, '1234567890abcdefXYZ')).toEqual({ ok: false, reason: 'replacement-invalid' })
    })

    it('文件别处原有、没变的命中不挡编辑', async () => {
      const line = await located(`- 示例 Bearer ${token}\n\n${RULE}\n`, RULE)
      expect(composeRuleEdit(line, '用 pnpm 安装依赖')).toMatchObject({ afterLine: '- 用 pnpm 安装依赖' })
    })
  })
})
