/** 一次「读不出时调入口」跑完之后，由登记的那一行自己断言。 */
export interface UnreadableRun {
  /** 造的读取故障到此刻真的触发了：没触发的话，下面几条断言过了也不算数。 */
  isHit: boolean
  /** 断言读不出的那份没被删、没被清、没被盖。先恢复可读再看。 */
  expectKept(): Promise<void>
  /** 断言说了没做全：命令看结果，没有面向用户结果的后台入口看日志。 */
  expectReported(): Promise<void> | void
  /**
   * 能重做的入口给 redone：恢复可读之后再调一次，断言这次做了。
   * 逐份处理的、已经做完主要那件事的给 rest：断言其余的照做了。
   */
  after: { redone: () => Promise<void> } | { rest: () => Promise<void> }
}

/** 破坏性入口登记表的一行：一个会删、清、盖、迁或写完成标记的入口，和一种读不出的情形。 */
export interface UnreadableEntry {
  /** 入口是什么，带上它会动什么。 */
  entry: string
  /** 什么读不出。 */
  fault: string
  /** 造出读不出、调这个入口。记忆根用 helpers/gui-command-env.ts 的 root；logged 是到现在为止告警和错误日志的全文。 */
  run(logged: () => string[]): Promise<UnreadableRun>
}
