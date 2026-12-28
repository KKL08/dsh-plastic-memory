/**
 * 项目在界面上的名字，只从这里取：服务端给的名字（工作区的标题或文件夹名）和区分信息随翻译函数带进来（见 PanelShell），
 * 没读到、或不在里面的写文件夹名。一句话、胶囊、下拉里用 projectLabel，左栏、标题、列表里用 ProjectTitle。
 */
import { sameScope, withoutForkSuffix, type ProjectName } from '../src/gui/contract.ts'
import type { Translate } from './i18n.tsx'
import { projectFolderName } from './path.ts'

/** 这个项目的名字和区分信息。 */
export function projectOf(projectKey: string, t: Translate): ProjectName {
  const known = t.projects?.find(p => sameScope({ kind: 'workspace', workspacePath: p.projectKey }, { kind: 'workspace', workspacePath: projectKey }))
  return known ?? { projectKey, name: projectFolderName(projectKey), folder: withoutForkSuffix(projectKey) }
}

/** 写成一段字：「api（legacy，未关联）」。 */
export function projectLabel(projectKey: string, t: Translate): string {
  const { name, hint, isUnlinked } = projectOf(projectKey, t)
  if (hint === undefined) return isUnlinked === undefined ? name : t('project.unlinked', { name })
  return t(isUnlinked === undefined ? 'project.hint' : 'project.hint.unlinked', { name, hint })
}

/** 项目的显示顺序：没有工作区在用的排最后，其余按名字，同名按上级目录、再按路径。 */
export function compareProjects(a: string, b: string, t: Translate): number {
  const [x, y] = [projectOf(a, t), projectOf(b, t)]
  return Number(x.isUnlinked ?? false) - Number(y.isUnlinked ?? false)
    || x.name.localeCompare(y.name) || (x.hint ?? '').localeCompare(y.hint ?? '') || a.localeCompare(b)
}

/** 名字后面跟次文字色的上级目录；放不下时先省略名字，目录留着。 */
export function ProjectTitle({ name, hint }: { name: string; hint?: string | undefined }) {
  return (
    <span className="pm-project">
      <span className="pm-project-name">{name}</span>
      {hint === undefined ? null : <>{' '}<span className="pm-project-hint">{hint}</span></>}
    </span>
  )
}

export const projectNameCss = `
.pm-project { display: inline-flex; align-items: baseline; gap: 6px; min-width: 0; max-width: 100%; }
.pm-project-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pm-project-hint { flex: none; max-width: 140px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; font-weight: 400; color: var(--pm-text-2); }
`
