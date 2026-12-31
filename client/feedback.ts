/** 「反馈与建议」打开的 GitHub 表单网址。文件名、栏位 id 和三行标签跟 `.github/ISSUE_TEMPLATE/` 里的表单一致。 */
const NEW_ISSUE_URL = 'https://github.com/KKL08/dsh-plastic-memory/issues/new'

/** 随网址带上的全部内容；取不到的不给，那一行留空由用户自己填。 */
export interface BugReportFacts {
  pluginVersion: string
  hostVersion?: string
  system?: string
  isDesktop?: boolean
}

export function bugReportUrl({ pluginVersion, hostVersion, system, isDesktop = false }: BugReportFacts): string {
  const host = hostVersion !== undefined && isDesktop ? `${hostVersion} (desktop)` : hostVersion
  const line = (label: string, value: string | undefined) => `- ${label}:${value === undefined ? '' : ` ${value}`}\n`
  const environment = line('插件版本 / Plugin version', pluginVersion)
    + line('DeepSeek Harness 版本 / DeepSeek Harness version', host)
    + line('操作系统 / OS', system)
  return `${NEW_ISSUE_URL}?${new URLSearchParams({ template: 'bug_report.yml', environment }).toString()}`
}

export const FEATURE_REQUEST_URL = `${NEW_ISSUE_URL}?template=feature_request.yml`
