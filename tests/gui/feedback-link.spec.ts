// 设置页「反馈与建议」的两个网址：预填的内容，以及和仓库里的 GitHub 表单对得上。
import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import { parse } from 'yaml'
import { bugReportUrl, FEATURE_REQUEST_URL } from '../../client/feedback.ts'

interface IssueForm { body: Array<{ id?: string; attributes: { value?: string } }> }

const form = async (url: string) => {
  const template = new URL(url).searchParams.get('template')!
  return parse(await readFile(new URL(`../../.github/ISSUE_TEMPLATE/${template}`, import.meta.url), 'utf8')) as IssueForm
}
const params = (url: string) => Object.fromEntries(new URL(url).searchParams)
const facts = { pluginVersion: '0.2.4', hostVersion: '0.4.0-rc.1', system: 'macOS (Darwin 25.6.0, arm64)' }

describe('反馈问题的网址', () => {
  it('三项都有：使用环境一栏逐行填好，只带约定的参数', () => {
    const url = bugReportUrl(facts)
    expect(url.startsWith('https://github.com/KKL08/dsh-plastic-memory/issues/new?')).toBe(true)
    expect(params(url)).toEqual({
      template: 'bug_report.yml',
      environment: [
        '- 插件版本 / Plugin version: 0.2.4',
        '- DeepSeek Harness 版本 / DeepSeek Harness version: 0.4.0-rc.1',
        '- 操作系统 / OS: macOS (Darwin 25.6.0, arm64)',
        '',
      ].join('\n'),
    })
  })

  it('桌面版：宿主版本后面标 (desktop)', () => {
    expect(params(bugReportUrl({ ...facts, isDesktop: true })).environment).toContain('DeepSeek Harness version: 0.4.0-rc.1 (desktop)\n')
  })

  it('只有插件版本：另外两行冒号后面留空，桌面版也不单独标', () => {
    for (const isDesktop of [false, true]) {
      expect(params(bugReportUrl({ pluginVersion: '0.2.4', isDesktop })).environment).toBe(
        '- 插件版本 / Plugin version: 0.2.4\n- DeepSeek Harness 版本 / DeepSeek Harness version:\n- 操作系统 / OS:\n',
      )
    }
  })

  it('和表单对得上：有使用环境这一栏，去掉填的内容就是表单自带的三行', async () => {
    const field = (await form(bugReportUrl(facts))).body.find(item => item.id === 'environment')
    const labels = params(bugReportUrl(facts)).environment!.replace(/: .*$/gm, ':')
    expect(labels.trimEnd()).toBe(field?.attributes.value?.trimEnd())
  })
})

describe('提建议的网址', () => {
  it('只打开功能建议的表单，不带版本', async () => {
    expect(FEATURE_REQUEST_URL).toBe('https://github.com/KKL08/dsh-plastic-memory/issues/new?template=feature_request.yml')
    expect((await form(FEATURE_REQUEST_URL)).body.length).toBeGreaterThan(0)
  })
})
