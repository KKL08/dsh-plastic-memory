/** 宿主登记着的一个工作区，此刻用着哪份项目记忆。 */
export type WorkspaceProject = { workspaceId: string; title: string } & (
  | {
    /** 有对照，换得了项目。 */
    isBound: true
    /** 现在的主文件夹。 */
    folder: string
    projectKey: string
    /** 它用过的全部项目键，含现在这份，不重复。 */
    usedProjectKeys: readonly string[]
    /** 建对照时发现这个文件夹留着以前的记忆，还没问过用户。那份现在还在不在、有没有人在用，要重新看。 */
    isSwitchOffered: boolean
  }
  | {
    isBound: false
    /** 建对照时会用的项目键；宿主没给主文件夹、算不出时为 undefined。 */
    projectKey: string | undefined
  }
)

/** 工作区和项目记忆的对应：看各工作区在用哪份，用户点头时换一份。只改对应关系，不搬、不删记忆。 */
export interface WorkspaceProjects {
  /**
   * 宿主登记着的全部工作区，每次现查。宿主不按工作区分项目记忆时为 undefined，这时另两个写方法也不能用。列不出工作区时抛错。
   * isComplete 为 false：有工作区的对照读不出，它在用哪份项目说不准，不能据此判断一份项目有没有工作区在用。
   */
  listChecked(): Promise<{ workspaces: WorkspaceProject[]; isComplete: boolean } | undefined>
  /** 这个项目是不是在这个文件夹上建的。 */
  isFromFolder(projectKey: string, folder: string): boolean
  /** 让这个工作区改用这个项目，并记成问过了，给出它账上的对话。能不能换由调用方先核对；没有对照的不动。 */
  switchProject(workspaceId: string, projectKey: string): Promise<string[]>
  /** 用户不换，记成问过了。没有对照的不动。 */
  declineSwitch(workspaceId: string): Promise<void>
}
