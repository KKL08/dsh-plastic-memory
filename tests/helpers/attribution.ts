import type { ProjectAttributor } from '../../src/capabilities/project-attribution.ts'

/** 会话适配器收的项目归属替身：按目录直接给项目键，缺省就是目录本身；没有目录为没有项目。 */
export function attributionBy(keyOf: (cwd: string) => string = cwd => cwd): Pick<ProjectAttributor, 'ofSession'> {
  return {
    ofSession: async ({ cwd }) => cwd === undefined
      ? { basis: 'none', isProvisional: false }
      : { projectKey: keyOf(cwd), currentDir: keyOf(cwd), basis: 'session-folder', isProvisional: false },
  }
}

/** 列出来的会话各归哪个项目的替身：目录就是项目。 */
export const ownDirectory: ProjectAttributor['ofListed'] = async sessions => sessions.map(({ cwd }) => cwd)
