/** 每项在一个文件里做一次替换，tests 按文件列出必须因断言失败的用例全名。 */
export interface Mutation {
  id: string
  description: string
  file: string
  before: string
  after: string
  tests: Record<string, [string, ...string[]]>
}

/** 用固定的错误写法核对测试能否识别同一种回归。 */
export const mutations: Mutation[] = [
  {
    id: 'scan-abort',
    description: '首次内容检查取消时应向上抛出取消错误，不能算作查完且没有发现',
    file: 'src/governance/semantic-scan.ts',
    before: 'if (isAbort(err, signal)) throw err\n    // 普通错误落到下面的重试',
    after: 'if (isAbort(err, signal)) return []',
    tests: {
      'tests/governance/semantic-scan.spec.ts': ['runSemanticScan > 用户取消（signal）时立即抛 AbortError，不重试'],
    },
  },
  {
    id: 'undo-recovery',
    description: '记忆写成后又被改过，恢复时不能补记撤销回执',
    file: 'src/governance/op-steps.ts',
    before: 'if (record === undefined) return\n      if (!isIntact) {',
    after: 'if (record === undefined) return\n      if (false) {',
    tests: {
      'tests/tools/undo-after-recovery.spec.ts': [
        '新建后手改了正文，恢复时不补回执，撤销后记忆仍在用且保留手改内容',
        '改写后由 0.2.0 续写，恢复时不补回执，撤销后仍是第三版',
      ],
    },
  },
  {
    id: 'shared-text',
    description: '原话相同的会话共用向量，发送前仍要逐个核对不回看标记',
    file: 'src/vector/backfill.ts',
    before: 'rows.filter(row => hashes.has(row.hash))',
    after: 'rows.filter(row => hashes.has(row.hash) && rows.find(r => r.hash === row.hash) === row)',
    tests: {
      'tests/search/vector-dialogue-backfill.spec.ts': ['两个会话的原话相同，取凭据期间只标 b 不回看，整批不发'],
    },
  },
  {
    id: 'no-review-read',
    description: '读不出不回看清单时不能发送原话',
    file: 'src/vector/backfill.ts',
    before: 'noReview.isMarkedNoReview(id).catch(() => true)',
    after: 'noReview.isMarkedNoReview(id).catch(() => false)',
    tests: {
      'tests/search/vector-dialogue-backfill.spec.ts': ['取凭据期间发生读不出清单，整批不发并撤掉失效会话的旧引用'],
    },
  },
  {
    id: 'session-project',
    description: '原话检索和引用读取都不能放行其他项目的会话',
    file: 'src/tools/session-access.ts',
    before: ' || entry.workspacePath !== context.workspacePath',
    after: '',
    tests: {
      'tests/tools/dialogue-search.spec.ts': ['主会话搜原话时查不到其他项目下会话的引用'],
      'tests/tools/source-message-ref.spec.ts': [
        '会话表无此会话或跨项目以及不回看均禁止读取',
        '日志放行与库路径一致，跨项目 时不读取日志',
        '带 offset 接着读和不带时一样过会话放行，跨项目 时正文一个字不给',
      ],
    },
  },
  {
    id: 'dreams-baseline',
    description: '新一轮梦境接手后，旧运行不能写基线',
    file: 'src/governance/dreams-records.ts',
    before: 'if ((await this.records.get(key))?.unfinished?.runId !== run.runId) return false',
    // 保留读取，另一条并发用例等读完才启动新运行。这里只去掉运行 id 核对。
    after: 'await this.records.get(key)',
    tests: {
      'tests/governance/dreams-records.spec.ts': ['一次运行的记录 > 别的进程已经开始了新的一次：旧的那次做完、没做完都不改记录，也不写基线'],
      'tests/governance/dreams-records-complete-lock.spec.ts': ['新运行更早接手并完成时旧运行返回 false，记录和基线原文不变'],
    },
  },
  {
    id: 'keyword-fallback',
    description: '向量检索抛错时仍要保留关键词结果',
    file: 'src/tools/search.ts',
    before: 'if (semantic.ok) ranked = semantic.value',
    after: 'ranked = semantic.ok ? semantic.value : []',
    tests: {
      'tests/tools/vector-memory-search.spec.ts': ['向量一路抛错时沿用原来的关键词结果'],
    },
  },
  {
    id: 'finding-recheck',
    description: '后一次体检复查相同记忆却没再报时，旧发现不再显示',
    file: 'src/governance/checkup-evidence.ts',
    before: 'return !rowsOf(copies[0]!).some(isRecheck)',
    after: 'return true',
    tests: {
      'tests/governance/checkup-evidence.spec.ts': ['现行发现 > 更晚一次体检的有效行重新查过同一组记忆（没再报）→ 旧发现不算现行；更晚的行只含其中一条、或指纹对不上，旧发现照旧'],
      'tests/tools/write-random-sequences.spec.ts': ['增量体检随机序列 > 更晚一次体检复查了同一条记忆却没再报，视图去掉旧发现'],
    },
  },
  {
    id: 'save-ownership',
    description: '锁内复核归属，防止子会话覆盖主会话刚接受的记忆',
    file: 'src/pipeline.ts',
    before: "current.status !== 'active' || notOwnPending(current, deps.session.id) !== undefined",
    after: "current.status !== 'active'",
    tests: {
      'tests/wiring/pipeline.spec.ts': ['runSavePipeline：子 agent 写入约束 > 归属检查之后、管线再读之前记录被接受：锁内重判后不写，接受后的内容和 reviewed 都保留'],
    },
  },
  {
    id: 'live-copy',
    description: '按 id 定位时优先选在用副本，防止较新的已删副本遮住它',
    file: 'src/storage/table.ts',
    before: 'resolveDuplicates(live.length > 0 ? live : copies, session)[0]',
    after: 'resolveDuplicates(copies, session)[0]',
    tests: {
      'tests/wiring/contracts/duplicate-id-writes.spec.ts': [
        '按 id 定位先挑在用副本：一层在用、另一层有更新的已删副本 > memory_forget 删的是在用那份：含密钥的 global 副本被物理删除',
        '按 id 定位先挑在用副本：一层在用、另一层有更新的已删副本 > memory_forget 软删的是在用那份',
        '按 id 定位先挑在用副本：一层在用、另一层有更新的已删副本 > memory_confirm refresh 刷新的是在用那份',
      ],
    },
  },
  {
    id: 'restore-purge',
    description: '快照还原收尾时撤回途中被彻底删除的记忆，防止误恢复',
    file: 'src/governance/snapshots.ts',
    before: 'if (settled !== undefined && settled.redacted !== true) continue',
    after: 'if (settled?.redacted !== true) continue',
    tests: {
      'tests/governance/snapshots.spec.ts': ['SnapshotStore.restore：恢复途中别处动了快照 > 写入时别的会话彻底删除了快照里唯一的一条（快照空了整份删掉）：仍在保留期内，刚写回的撤回'],
    },
  },
  {
    id: 'source-disabled',
    description: '等会话表时原话检索被关闭，读取引用前要重新核对开关',
    file: 'src/tools/source.ts',
    before: "if (!deps.isDialogueEnabled?.()) return unavailable('原话检索没开')\n    const current = store.state()",
    after: 'const current = store.state()',
    tests: {
      'tests/tools/source-message-ref.spec.ts': [
        '等会话表的时候原话功能关了：不给原话',
        '等会话表的时候原话功能关了：带 {"offset":8000} 读日志也不给原话',
        '等会话表的时候原话功能关了：带 {"window":24} 读日志也不给原话',
      ],
    },
  },
  {
    id: 'quote-scope',
    description: '区分收录范围外的会话和仍在排队的会话，避免把未收录的原话报成整理中',
    file: 'src/search/memory-quotes.ts',
    before: "library.isOutOfScope && !library.isQueued ? 'not-collected' : 'pending'",
    after: "'pending'",
    tests: {
      'tests/search/memory-quotes.spec.ts': ['库里有没有这一轮 > 库里没有这个会话的行：上次对账时它就不在收录范围、也没人排它进队，才算没有收录'],
    },
  },
  {
    id: 'purge-view-older',
    description: '视图早于记下的时刻时，缺了这条不能判成已彻底删除',
    file: 'client/deletions.ts',
    before: 'at <= savedAt || ',
    after: '',
    tests: {
      'client/hosts/dsh/chat/chat-cards.spec.tsx': ['交付卡与其他界面共用删除状态 > Agent 在对话里彻底删除（两份视图里都没有了） > 视图生成在记下之前（刚记下、视图还没写）：不判彻底删除'],
    },
  },
  {
    id: 'purge-view-pair',
    description: '两份视图不是同一次收集写的，不能拿来判彻底删除',
    file: 'client/deletions.ts',
    before: 'const at = deleted?.at !== undefined && deleted.at === library?.at ? deleted.at : undefined',
    after: 'const at = deleted?.at',
    tests: {
      'client/hosts/dsh/chat/chat-cards.spec.tsx': ['交付卡与其他界面共用删除状态 > Agent 在对话里彻底删除（两份视图里都没有了） > 两份视图不是同一次收集写的：不判彻底删除'],
    },
  },
  {
    id: 'purge-view-undated',
    description: '旧视图文件没有生成时刻，不能拿来判彻底删除',
    file: 'client/deletions.ts',
    before: 'const at = deleted?.at !== undefined && deleted.at === library?.at ? deleted.at : undefined',
    after: 'const at = deleted !== undefined && deleted.at === library?.at ? deleted.at ?? Infinity : undefined',
    tests: {
      'client/hosts/dsh/chat/chat-cards.spec.tsx': ['交付卡与其他界面共用删除状态 > Agent 在对话里彻底删除（两份视图里都没有了） > 旧视图文件没有 generatedAt：不判彻底删除'],
    },
  },
]
