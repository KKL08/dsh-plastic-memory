# 插件配置

[返回首页](../README.md)

在 Profile 对应的 `cordis.patch.yml` 中调整 `plastic-memory` 配置：


| 配置项                              | 默认值               | 说明                                                           |
| -------------------------------- | ----------------- | ------------------------------------------------------------ |
| `writeMode`                      | `'proactive'`     | 写入模式（目前唯一值，后续会扩展更多模式）                                        |
| `snapshotTokenBudget`            | `4000`            | 每次对话自动带入记忆的 token 上限，对话中检索到的不计入                  |
| `snapshotOverflow`               | `'relax'`         | 超出上限时：`relax` 全部带入并按 25% 一档提醒 / `strict` 严格按上限截断并提示漏掉几条          |
| `evidenceLookup`                 | `'strict'`        | 什么时候溯源记忆出处：`off`（只在你要求时） / `strict`（遇到矛盾或高风险时） / `active`（主动核对：需要更多背景时也会回查）         |
| `template`                       | `'custom'`        | 当前场景：`custom`（通用）/ `coding` / `office` / 自己建的场景 id；指向不存在的场景时按通用运行      |
| `customTypes`                    | `{}`              | 自定义记忆类型定义字典，进入类型池                                       |
| `scenes`                         | 编码、办公两项          | 场景定义：`label` 场景名、`types` 包含的类型（1 到 8 类）。通用场景固定，不写在这里 |
| `removedPresetTypes`             | `[]`              | 删掉的预设类型（`procedure`、`decision`）：不再新增，已有记忆照常读取          |
| `builtinDecayDays`               | `{}`              | 通用五类的确认周期（天），按类型名写，例如 `project: 14`：超过这么多天没确认的记忆标为可能过时。填 1 到 365 的整数，没写的按出厂周期 |
| `builtinTypeOverrides`           | `{}`              | 通用五类改过的定义，按类型名写，每类可写 `description`、`whenToSave`、`howToUse`、`recall`、`governancePriority`，例如 `project: { recall: core }`。没写的字段按出厂定义；中文名、英文名不能改，确认周期写在 `builtinDecayDays` |
| `governance.enabled`             | `true`            | 是否启用主动治理层（体检、健康分、冲突裁决、提权、子 agent 写入等），只能在配置文件里改 |
| `governance.relatedRecheck`      | `false`           | 实验：治理启用时，一条记忆有了状态变化、被纠正或被替换（助手保存时标明、被新记忆取代、并成另一条的历史版本，包括记忆梦境处理的和你采纳的方案），给通过关联引用它的在用决定发复查提醒；界面上的改写、融合、整理不发；只能在配置文件里改，关掉后下一次体检清掉还没处理的关联复查提醒 |
| `governance.toolLoading`         | `'on-demand'`     | 快照、体检、健康分、提升四个工具（`memory_snapshot`、`memory_scan`、`memory_health`、`memory_promote`）什么时候给模型：`on-demand` 对话开头不加载，模型要用时先调 `memory_load_tools`，它返回之后这个对话里可用，新开或恢复的对话要再调一次；`eager` 一开始就全部加载，没有 `memory_load_tools`。`governance.enabled` 为 `false` 时不看这一项：`memory_snapshot` 一开始就加载，另外三个不加载。只能在配置文件里改，改了当场生效 |
| `governance.scan.tokenCap`       | `200000`          | 一次体检最多发给模型多少 token（估算），记忆梦境里的体检也按它算；放不下的部分留给之后的体检接着查。填正数，`0` 或负数按默认。设置页「怎么管 › 体检」里可以在 100,000 到 1,000,000 之间调 |
| `governance.health.sensitivity`  | `'normal'`        | 健康警报灵敏度：`conservative` / `normal` / `proactive`              |
| `governance.globalPromoteTarget` | `'plugin-global'` | 提权目标：`plugin-global`（插件全局域）或 `agents-md`（`${DSH_HOME:-~/.dsh}/AGENTS.md`） |
| `retention.days`                 | `14`              | 最近删除的记忆和改前快照（撤销）保留几天，填正整数（只能在配置文件里改）。调小后，已超过新天数的已删记忆和撤销记录不能再恢复，下一次清理时清掉 |
| `history.mergeWindowMinutes`     | `0`               | 同一个对话在设定的分钟数内接连改同一条记忆的状态，只留一个历史版本（只能在配置文件里改），改了下一次保存生效。默认 `0`：只在旧正文后面接着写的状态变化不另存（旧内容还在正文里），其余每次状态变化都单独留一版 |
| `history.cleanupOldVersions`     | `false`           | 自动清理历史版本：默认关，所有历史版本都留着；打开后，维护时清掉超过保留期（下一项 keepAllDays 的天数）的版本（被决定引用为前提的、从别的记忆并进来的照旧保留），清掉的找不回来。设置页「怎么管 › 存储」也能改。以前的 retention、thinEveryDays、keepRecent 三项已取消，配置里写着也不起作用。几台设备共用一个记忆库时请一起升级；还在用 0.2.1-beta.1、beta.2 的设备，把它配置里 history 下的 retention 设成 all，不然它会照旧规则清理历史版本 |
| `history.keepAllDays`            | `14`              | 打开自动清理时，这么多天内的版本都留着（只能在配置文件里改）；版本的年龄从它结束、写下两个时间里较晚的那个算起 |
| `brewingDreams.minIntervalDays`  | `7`               | 记忆梦境（Brewing Dreams）：距上次运行做完至少隔几天；设置页「怎么管 › 记忆梦境 › 两次运行的最短间隔」也能改（1 到 30 天） |
| `brewingDreams.minChanges`       | `30`              | 记忆梦境：上次做完之后内容变了的记忆达到这个数量才再运行；设置页「怎么管 › 记忆梦境 › 更多运行条件 › 记忆变化最少」也能改（10 到 200 条） |
| `brewingDreams.minNewMessages`   | `50`              | 记忆梦境：回看补记开着时，上次做完之后没回看过的用户消息达到这个数量，也算有事可做；设置页「怎么管 › 记忆梦境 › 更多运行条件 › 新消息最少」也能改（10 到 500 条） |
| `brewingDreams.idleMinutes`      | `30`              | 记忆梦境：涉及的项目目录都没有会话在跑、并且空闲达到设定的分钟数才开始；设置页「怎么管 › 记忆梦境 › 更多运行条件 › 最短空闲时间」也能改（5 到 120 分钟） |
| `brewingDreams.weeklyTokenCap`   | `2000000`         | 记忆梦境：最近七天的用量上限（token），到了就不再开始新的一次；`0` 为不限。设置页「怎么管 › 记忆梦境 › 每周用量上限」也能改（200 万到 1,000 万） |
| `brewingDreams.maxChangeRatio`   | `0.3`             | 记忆梦境：一次运行最多改动这个范围在用记忆的比例（0 到 1）；按比例算出的上限不到 10 条时，上限取 10 条；剩下的留给下一次（只能在配置文件里改） |
| `brewingDreams.tier`             | `'gatekeep'`      | 记忆梦境改动重要记忆的方式：`gatekeep`（先问你）改写或补充前先等你确认，合并只给出建议 / `trust`（梦境自主优化）直接改、在报告里标「重要」；设置页「怎么管 › 记忆梦境 › 改重要记忆前」也能改 |
| `brewingDreams.focusTypes`       | `['preference', 'profile', 'decision']` | 这些类型里你明说过的记忆算重要记忆，选「先问你」时由你决定怎么改；设置页「哪些类型算重要记忆」也能改 |
| `brewingDreams.maxDrillDowns`    | `5`               | 记忆梦境：一次运行最多回原对话补全几处，`0` 为不补全（只能在配置文件里改） |
| `brewingDreams.sessionRetention` | `'recent'`        | 记忆梦境整理完的会话怎么保留：`recent` 只保留最近几场 / `archive` 每场结束后归档 / `all` 全部保留。你在里面发过言的会话始终保留。需要 DeepSeek Harness 0.4.0-rc.1 及以上版本；设置页「怎么管 › 记忆梦境 › 整理完的会话」也能改 |
| `brewingDreams.keepSessions`     | `5`               | 选 `recent` 时保留最近几场，最多 `100`；设置页同一处也能改 |
| `index.maxTopics`                | `30`              | 每个作用域（全局、每个项目各算）最多几个主题，到了上限不再新建主题（只能在配置文件里改）。开着记忆梦境时，主题数到上限的 90%，梦境运行时会去掉没有记忆的主题；想留着某个空主题，在它的主题页里写一行备注 |
| `subagent.maxSavesPerSession`    | `10`              | 每个子 agent 会话最多新建几条记忆（只能在配置文件里改），改了下一次保存生效 |
| `accent`                         | `'ella'`          | 界面主题色：`ella`（艾拉主题色）/ `blue-whale`（大肥鱼主题色，跟随 DeepSeek Harness 品牌蓝） |
| `timelineView`                   | `true`            | 实验：记忆查看的分组方式里有没有「按时间线」；设置页「其他设置 › 按时间线查看记忆」 |
| `memoryRoot`                     | `''`              | 存储根路径，缺省为 `~/.lightcone/plastic-memory/memories`；`DSH_HOME` 指向别处时为 `$DSH_HOME/memories`；只有 `~/.dsh` 在单独的磁盘上，并且缺省位置还没有记忆时，为 `~/.dsh/memories`；改了要重启 DeepSeek Harness 才生效                     |
| `search.source`                  | `'both'`          | 检索查哪里：`both` 记忆和过往对话的原话 / `memory` 只查记忆 / `dialogue` 只查原话；设置页「检索策略」 |
| `search.memoryQuotes`            | `true`            | 检索结果里排前三、且含全部关键词的记忆附上出处那一轮的一问一答；设置页「记忆附带出处原话」 |
| `search.dialogueTokenBudget`     | 不设              | 每次检索「其他原话」最多多少 token，按 300 一段向下取整、最少 300。只在配置文件里起作用，不设就不单独限制；在设置页改动并保存「每次检索最多返回」时，这一项会被一并清除 |
| `search.outputCharBudget`        | `7500`            | 每次检索最多返回多少个字符：小数向下取整，不足 3,000 按 3,000，不是数字按 7,500。设置页「怎么用 › 检索 › 每次检索最多返回」可调 3,000 到 20,000。DeepSeek Harness 工具结果裁剪阈值缺省 8,192 个字符，只放得下 7,782 个字符；设得比这更高时，检索会自动把这个阈值调高到够用（只在内存里改，重启后下次检索再调），其他工具的长结果也会保留得更多。调不成时，按阈值的 95% 返回，最少 3,000 |
| `search.dialogueToolResults`     | `false`           | 检索原话和按引用看原文时带不带工具输出（对话原文记录库只收报错和较短的输出），对应设置页的「检索工具输出」。能搜到哪些见 [检索工具输出](search.md#检索工具输出)。关着时模型也能明确要求带上工具调用和结果；按引用读工具输出（含接着读）必须这样要求 |
| `search.userDictionaryPath`      | 不设                | 用户词典路径（只能在配置文件里改）：追加在内置词典之上，改了下一次搜索生效。要填绝对路径；每行「词 词频 词性」，词频必填，不带词频的词条不生效，例如 `插件记忆 10 n`。没装 `@node-rs/jieba` 时不生效 |

除 `memoryRoot` 外，改动都不用重启，已开着的对话下一步就按新设置来。

下面这些在界面上设置，存在 `<memoryRoot>/.state/` 里，不写进 `cordis.patch.yml`：自动体检的频率、记忆梦境和回看补记的范围开关、不回看的会话（都在记忆页按范围设），以及体检、记忆梦境各自选的模型（在设置页选）。
