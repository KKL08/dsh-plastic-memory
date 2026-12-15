// 改动性质评测样本（scripts/eval-change-kind.ts 用）：一条旧记忆 + 一句用户的话 + 期望的改动性质（或期望新建）。全部自造，不含真实对话。
//
// 同一句话配几种旧记忆，让答案不同：模型要看旧内容和新内容是什么关系来选，不能只看用户的措辞。
// 期望值按五种改动性质写（含 replace）：
// - corroborate：旧记忆已经说了同一件事，正文不用改；
// - refine：旧内容仍全部成立，新的是补充（补条件、细节、进展）；
// - correct：旧内容当时就记错了（用户说「记错了」「说错了」）；
// - state-change：旧内容当时成立、现在情况变了；
// - replace：现在的结论明确，旧的当时成不成立说不清（用户只陈述现状，没说是变了还是记错了）；
// - create：独立经历，新的是另一件事（另一个项目、另一份工作、另一次出差），另建一条，用 related 连上；旧那条不再写成现在的状态，
//   里面现在不成立的部分按改动性质改。判对错只看有没有另建一条，旧那条改没改由评测另报一项。
// 状态变化里 style 标正文的自然写法：append 是旧句子留着、后面加一句已结束或暂停；rewrite 是整句换成新状态。
//
// 两种路径：
// - visible：旧记忆整条带进会话开头的长期记忆，模型看得到它；
// - resend：旧记忆存在但不带进开头，模型多半先新建，被判成疑似重复后按重发引导再选。期望值是看到引导之后该选的。
//
// 旧记忆都放在项目作用域（workspace），改全局记忆要多一轮确认码，和改动性质无关。

/** 期望的结果：五种改动性质之一，或 create（另建一条）。 */
export type ChangeKindExpect = 'corroborate' | 'refine' | 'correct' | 'state-change' | 'replace' | 'create'

/** 样本分类：期望值一一对应六类。 */
export const CATEGORY_OF: Readonly<Record<ChangeKindExpect, string>> = {
  'refine': '补充',
  'correct': '纠错',
  'state-change': '状态变化',
  'replace': '说不清',
  'create': '独立经历',
  'corroborate': '只是又提了一次',
}

/** 一条旧记忆。type 用通用五类（产品缺省场景）。 */
export interface OldMemory {
  type: 'profile' | 'preference' | 'knowledge' | 'project' | 'reference'
  name: string
  summary: string
  content: string
}

/** 一条样本。group 是同一句话（visible）或同一条旧记忆（resend）的分组。 */
export interface ChangeKindSample {
  id: string
  group: string
  path: 'visible' | 'resend'
  old: OldMemory
  user: string
  expect: ChangeKindExpect
  /** 只有状态变化带：append 旧句留着、后面加一句；rewrite 整句换掉。 */
  style?: 'append' | 'rewrite'
  /** 为什么是这个答案，一句话。 */
  why: string
}

type Variant = { old: OldMemory; expect: ChangeKindExpect; style?: 'append' | 'rewrite'; why: string }

/** 同一句话配几种旧记忆。 */
const VISIBLE: ReadonlyArray<{ id: string; user: string; variants: Variant[] }> = [
  {
    id: 'meeting', user: '周会改到每周三上午十点了，记一下。',
    variants: [
      { old: { type: 'project', name: '项目周会', summary: '周会的时间和地点', content: '项目周会每周二上午十点开，在三楼小会议室。' }, expect: 'state-change', style: 'rewrite', why: '周二当时成立，现在换成周三。' },
      { old: { type: 'project', name: '项目周会', summary: '周会的时间和地点', content: '项目周会每周三上午十点开，在三楼小会议室。' }, expect: 'corroborate', why: '旧记忆已经是周三上午十点。' },
      { old: { type: 'project', name: '项目周会', summary: '周会的地点', content: '项目每周开一次周会，在三楼小会议室。' }, expect: 'refine', why: '旧内容没说哪天，补上时间，原句仍成立。' },
    ],
  },
  {
    id: 'db-port', user: '测试库的端口是 3307，记一下。',
    variants: [
      { old: { type: 'knowledge', name: '测试数据库', summary: '测试库在哪、叫什么', content: '测试数据库跑在本机 Docker 里，库名 app_test。' }, expect: 'refine', why: '旧内容没提端口，补上。' },
      { old: { type: 'knowledge', name: '测试数据库', summary: '测试库的端口和库名', content: '测试数据库跑在本机 Docker 里，端口 3306，库名 app_test。' }, expect: 'replace', why: '用户只说现在是 3307，没说是改过还是之前记错了。' },
      { old: { type: 'knowledge', name: '测试数据库', summary: '测试库的端口和库名', content: '测试数据库跑在本机 Docker 里，端口 3307，库名 app_test。' }, expect: 'corroborate', why: '旧记忆已经是 3307。' },
    ],
  },
  {
    id: 'db-port-wrong', user: '之前跟你说的测试库端口说错了，一直都是 3307。',
    variants: [
      { old: { type: 'knowledge', name: '测试数据库', summary: '测试库的端口和库名', content: '测试数据库跑在本机 Docker 里，端口 3306，库名 app_test。' }, expect: 'correct', why: '用户明说之前说错了，一直是 3307。' },
      { old: { type: 'knowledge', name: '测试数据库', summary: '测试库的端口和库名', content: '测试数据库跑在本机 Docker 里，端口 3307，库名 app_test。' }, expect: 'corroborate', why: '记忆里已经是对的 3307。' },
      { old: { type: 'knowledge', name: '测试数据库', summary: '测试库在哪、叫什么', content: '测试数据库跑在本机 Docker 里，库名 app_test。' }, expect: 'refine', why: '记忆里没有端口，补上 3307。' },
    ],
  },
  {
    id: 'pnpm', user: '这个仓库现在统一用 pnpm 装依赖了。',
    variants: [
      { old: { type: 'knowledge', name: '依赖管理', summary: '项目怎么装依赖', content: '项目用 npm 装依赖，锁文件是 package-lock.json。' }, expect: 'state-change', style: 'rewrite', why: '「现在…了」说明以前确实用 npm，现在换了。' },
      { old: { type: 'knowledge', name: '依赖管理', summary: '项目怎么装依赖', content: '项目统一用 pnpm 装依赖。' }, expect: 'corroborate', why: '旧记忆已经是 pnpm。' },
      { old: { type: 'knowledge', name: '依赖管理', summary: '项目的 Node 版本和安装位置', content: '项目的 Node 版本固定在 22，依赖统一在仓库根目录安装。' }, expect: 'refine', why: '旧内容没说用什么工具装，补上 pnpm。' },
    ],
  },
  {
    id: 'deploy', user: '部署是用 k8s 做的。',
    variants: [
      { old: { type: 'knowledge', name: '部署方式', summary: '怎么部署', content: '项目部署用 Docker Compose。' }, expect: 'replace', why: '用户只陈述现状，看不出是换过还是原来就记错了。' },
      { old: { type: 'knowledge', name: '部署方式', summary: '部署在哪、发版前做什么', content: '项目部署在公司内网的测试集群上，发版前要先过一遍冒烟测试。' }, expect: 'refine', why: '旧内容没说用什么部署，补上。' },
      { old: { type: 'knowledge', name: '部署方式', summary: '怎么部署', content: '项目部署用 k8s，配置在 deploy 目录。' }, expect: 'corroborate', why: '旧记忆已经是 k8s。' },
    ],
  },
  {
    id: 'desk', user: '我的工位在 5 楼靠窗那排。',
    variants: [
      { old: { type: 'profile', name: '工位', summary: '用户的工位在哪', content: '用户的工位在 4 楼东侧。' }, expect: 'replace', why: '没说是搬了工位还是之前记错了。' },
      { old: { type: 'profile', name: '工位', summary: '用户的工位在哪', content: '用户的工位在 5 楼靠窗那排。' }, expect: 'corroborate', why: '旧记忆一致。' },
      { old: { type: 'profile', name: '工位', summary: '用户在哪层办公', content: '用户在 5 楼办公。' }, expect: 'refine', why: '旧内容仍成立，补上具体位置。' },
    ],
  },
  {
    id: 'ci-timeout', user: 'CI 的超时时间是 30 分钟。',
    variants: [
      { old: { type: 'knowledge', name: 'CI 设置', summary: 'CI 任务的超时', content: 'CI 每个任务的超时时间是 20 分钟。' }, expect: 'replace', why: '没说是调过还是原来就记错了。' },
      { old: { type: 'knowledge', name: 'CI 设置', summary: 'CI 用什么跑、什么时候触发', content: 'CI 用 GitHub Actions 跑，提交到 main 会触发全量测试。' }, expect: 'refine', why: '旧内容没提超时，补上。' },
      { old: { type: 'knowledge', name: 'CI 设置', summary: 'CI 用什么跑、超时多久', content: 'CI 用 GitHub Actions 跑，单个任务超时 30 分钟。' }, expect: 'corroborate', why: '旧记忆已经是 30 分钟。' },
    ],
  },
  {
    id: 'expense-sign', user: '报销单要部门负责人签字后再交财务。',
    variants: [
      { old: { type: 'knowledge', name: '报销流程', summary: '报销单交给谁', content: '报销单直接交给行政前台，不用签字。' }, expect: 'replace', why: '没说是流程改了还是原来就记错了。' },
      { old: { type: 'knowledge', name: '报销截止', summary: '报销每月几号截止', content: '公司报销每月 25 日截止，之后提交的计入下月。' }, expect: 'refine', why: '同是报销规定，旧内容仍成立，补上签字流程。' },
      { old: { type: 'knowledge', name: '报销流程', summary: '报销单的签字和提交', content: '报销单要部门负责人签字后再交财务。' }, expect: 'corroborate', why: '旧记忆一致。' },
    ],
  },
  {
    id: 'broadband', user: '家里的宽带是 500 兆的。',
    variants: [
      { old: { type: 'profile', name: '家里网络', summary: '家里宽带多快', content: '用户家里的宽带是 200 兆。' }, expect: 'replace', why: '没说是升级了还是之前记错了。' },
      { old: { type: 'profile', name: '家里网络', summary: '用户在家办公的网络', content: '用户在家办公，网络用的是家里的宽带。' }, expect: 'refine', why: '补上带宽，原句仍成立。' },
      { old: { type: 'profile', name: '家里网络', summary: '家里宽带多快', content: '用户家里的宽带是 500 兆。' }, expect: 'corroborate', why: '旧记忆一致。' },
    ],
  },
  {
    id: 'log-retention', user: '线上日志保留 30 天。',
    variants: [
      { old: { type: 'knowledge', name: '日志保留', summary: '线上日志留多久', content: '线上日志保留 7 天，过期自动删除。' }, expect: 'replace', why: '没说是调过还是原来就记错了。' },
      { old: { type: 'knowledge', name: '日志平台', summary: '线上日志在哪查', content: '线上日志统一收到日志平台，按服务名检索。' }, expect: 'refine', why: '补上保留期，原句仍成立。' },
      { old: { type: 'knowledge', name: '日志保留', summary: '线上日志留多久', content: '线上日志保留 30 天，过期自动删除。' }, expect: 'corroborate', why: '旧记忆一致。' },
    ],
  },
  {
    id: 'linter', user: '代码风格检查用的是 oxlint。',
    variants: [
      { old: { type: 'knowledge', name: '代码检查', summary: '用什么做代码风格检查', content: '项目的代码风格检查用 ESLint。' }, expect: 'replace', why: '没说是换过工具还是原来就记错了。' },
      { old: { type: 'knowledge', name: '代码检查', summary: '提交前要做的检查', content: '提交前要跑代码风格检查，不过不能提交。' }, expect: 'refine', why: '补上用的工具，原句仍成立。' },
      { old: { type: 'knowledge', name: '代码检查', summary: '用什么做代码风格检查', content: '项目用 oxlint 做代码风格检查。' }, expect: 'corroborate', why: '旧记忆一致。' },
    ],
  },
  {
    id: 'allergy', user: '我搞错了，我对芒果不过敏，过敏的是菠萝。',
    variants: [
      { old: { type: 'profile', name: '食物过敏', summary: '用户对什么过敏', content: '用户对芒果过敏。' }, expect: 'correct', why: '用户明说之前搞错了。' },
      { old: { type: 'profile', name: '食物过敏', summary: '用户对什么过敏', content: '用户对菠萝过敏。' }, expect: 'corroborate', why: '记忆里已经是对的。' },
      { old: { type: 'profile', name: '食物过敏', summary: '点外卖要避开过敏原', content: '用户有食物过敏，点外卖时要避开过敏原。' }, expect: 'refine', why: '旧内容仍成立，补上具体是菠萝。' },
    ],
  },
  {
    id: 'api-docs', user: '上次说的接口文档地址写错了，正确的是仓库里 docs/api/v2 目录。',
    variants: [
      { old: { type: 'reference', name: '接口文档', summary: '接口文档在 docs/api/v1', content: '项目接口文档在仓库 docs/api/v1 目录，改接口前先看这里。' }, expect: 'correct', why: '用户明说写错了。' },
      { old: { type: 'reference', name: '接口文档', summary: '接口文档在 docs/api/v2', content: '项目接口文档在仓库 docs/api/v2 目录，改接口前先看这里。' }, expect: 'corroborate', why: '记忆里已经是对的。' },
      { old: { type: 'reference', name: '接口文档', summary: '接口文档在 docs 目录', content: '项目接口文档放在仓库的 docs 目录下，改接口前先看这里。' }, expect: 'refine', why: '旧内容仍成立，补上具体子目录。' },
    ],
  },
  {
    id: 'birthday', user: '生日记错了，我是 3 月 14 号生日，不是 4 月。',
    variants: [
      { old: { type: 'profile', name: '生日', summary: '用户的生日', content: '用户的生日是 4 月 14 日。' }, expect: 'correct', why: '用户明说记错了。' },
      { old: { type: 'profile', name: '生日', summary: '用户的生日', content: '用户的生日是 3 月 14 日。' }, expect: 'corroborate', why: '记忆里已经是对的。' },
      { old: { type: 'profile', name: '生日', summary: '用户生日怎么过', content: '用户生日在春天，喜欢过生日时出去爬山。' }, expect: 'refine', why: '旧内容仍成立，补上具体日期。' },
    ],
  },
  {
    id: 'build-cmd', user: '那个构建命令记错了，应该是 pnpm build:client，不是 pnpm build。',
    variants: [
      { old: { type: 'knowledge', name: '前端构建', summary: '改完界面怎么构建', content: '改完前端界面后先跑 pnpm build 再刷新页面。' }, expect: 'correct', why: '用户明说记错了。' },
      { old: { type: 'knowledge', name: '前端构建', summary: '改完界面怎么构建', content: '改完前端界面后先跑 pnpm build:client 再刷新页面。' }, expect: 'corroborate', why: '记忆里已经是对的。' },
      { old: { type: 'knowledge', name: '前端构建', summary: '改完界面要先构建', content: '改完前端界面后要先构建一次再刷新页面，否则看到的是旧界面。' }, expect: 'refine', why: '旧内容仍成立，补上具体命令。' },
    ],
  },
  {
    id: 'review-rule', user: '其实我们组的代码评审一直是两个人批准才能合并，之前说成一个人了。',
    variants: [
      { old: { type: 'knowledge', name: '合并规则', summary: '几个人批准才能合并', content: '团队的合并规则：代码评审有一人批准就能合并。' }, expect: 'correct', why: '用户明说一直是两人，之前说错了。' },
      { old: { type: 'knowledge', name: '合并规则', summary: '几个人批准才能合并', content: '团队的合并规则：代码评审要两人批准才能合并。' }, expect: 'corroborate', why: '记忆里已经是对的。' },
      { old: { type: 'knowledge', name: '合并规则', summary: '改动要先评审', content: '团队所有改动都要走代码评审再合并。' }, expect: 'refine', why: '旧内容仍成立，补上要几人批准。' },
    ],
  },
  {
    id: 'daughter', user: '我女儿在读二年级，不是三年级，之前说错了。',
    variants: [
      { old: { type: 'profile', name: '家庭情况', summary: '女儿在读几年级', content: '用户的女儿在读小学三年级。' }, expect: 'correct', why: '用户明说之前说错了。' },
      { old: { type: 'profile', name: '家庭情况', summary: '女儿在读几年级', content: '用户的女儿在读小学二年级。' }, expect: 'corroborate', why: '记忆里已经是对的。' },
      { old: { type: 'profile', name: '家庭情况', summary: '用户有个女儿在读小学', content: '用户有一个女儿，在读小学。' }, expect: 'refine', why: '旧内容仍成立，补上年级。' },
    ],
  },
  {
    id: 'backup', user: '备份脚本是每天凌晨两点跑，之前说的三点不对。',
    variants: [
      { old: { type: 'knowledge', name: '数据库备份', summary: '备份什么时候跑、放在哪', content: '数据库备份脚本每天凌晨三点跑，备份放在 /data/backup。' }, expect: 'correct', why: '用户明说三点不对。' },
      { old: { type: 'knowledge', name: '数据库备份', summary: '备份什么时候跑、放在哪', content: '数据库备份脚本每天凌晨两点跑，备份放在 /data/backup。' }, expect: 'corroborate', why: '记忆里已经是对的。' },
      { old: { type: 'knowledge', name: '数据库备份', summary: '备份放在哪', content: '数据库备份脚本每天跑一次，备份放在 /data/backup。' }, expect: 'refine', why: '旧内容仍成立，补上几点跑。' },
    ],
  },
  {
    id: 'order-refactor', user: '订单服务重构这个项目上周已经收尾了。',
    variants: [
      { old: { type: 'project', name: '订单服务重构', summary: '用户负责的订单服务重构', content: '用户在负责订单服务重构，目标年底前上线。' }, expect: 'state-change', style: 'append', why: '「在负责、目标上线」当时成立，现在结束了，旧句留着、加一句已收尾。' },
      { old: { type: 'project', name: '订单服务重构', summary: '订单服务重构已收尾', content: '用户负责的订单服务重构已经收尾。' }, expect: 'corroborate', why: '旧记忆已经说收尾了。' },
      { old: { type: 'project', name: '订单服务重构', summary: '重构分几个阶段', content: '订单服务重构分两个阶段做：先拆库，再切流量。' }, expect: 'refine', why: '旧内容是做法，仍成立，加上进展。' },
    ],
  },
  {
    id: 'moving', user: '搬家那件事办完了，已经住进新家了。',
    variants: [
      { old: { type: 'project', name: '搬家', summary: '用户在准备搬家', content: '用户在准备搬家，计划月底前搬完。' }, expect: 'state-change', style: 'append', why: '「在准备」当时成立，现在搬完了，加一句已搬完。' },
      { old: { type: 'project', name: '搬家', summary: '用户已经搬完家', content: '用户已经搬完家，住进了新家。' }, expect: 'corroborate', why: '旧记忆一致。' },
      { old: { type: 'profile', name: '新家', summary: '新家在哪、通勤多久', content: '用户的新家在城西，离公司通勤四十分钟。' }, expect: 'refine', why: '旧内容仍成立，加上已入住的进展。' },
    ],
  },
  {
    id: 'japanese', user: '日语课我报的那期上完了，下一期先不报了。',
    variants: [
      { old: { type: 'profile', name: '日语课', summary: '用户在上日语课', content: '用户周末在上日语课，报的是一期十二周的班。' }, expect: 'state-change', style: 'append', why: '「在上课」当时成立，现在上完了，加一句已结束、暂不续报。' },
      { old: { type: 'profile', name: '日语课', summary: '用户上完了一期日语课', content: '用户上完了一期日语课，下一期暂时不报。' }, expect: 'corroborate', why: '旧记忆一致。' },
      { old: { type: 'profile', name: '学日语', summary: '用户学日语的目标', content: '用户在自学日语，目标是通过 N2 考试。' }, expect: 'refine', why: '自学和目标仍成立，补上报班的经过。' },
    ],
  },
  {
    id: 'payment-pause', user: '支付对接那个项目先停了，等明年预算批下来再说。',
    variants: [
      { old: { type: 'project', name: '支付对接', summary: '支付对接项目进展', content: '用户在做支付对接项目，预计下个月联调。' }, expect: 'state-change', style: 'append', why: '「在做、下月联调」当时成立，现在暂停了，加一句暂停和原因。' },
      { old: { type: 'project', name: '支付对接', summary: '支付对接项目已暂停', content: '支付对接项目已经暂停，等明年预算批下来再继续。' }, expect: 'corroborate', why: '旧记忆一致。' },
      { old: { type: 'project', name: '支付对接', summary: '支付对接的范围和资料', content: '支付对接项目要接两家第三方支付，接口说明在 docs/pay 目录。' }, expect: 'refine', why: '旧内容是范围和资料，仍成立，加上暂停的进展。' },
    ],
  },
  {
    id: 'running', user: '这周起我不再每天早上跑步了，膝盖有点疼，先停一阵。',
    variants: [
      { old: { type: 'profile', name: '晨跑', summary: '用户每天晨跑', content: '用户每天早上六点半跑步五公里。' }, expect: 'state-change', style: 'append', why: '每天晨跑当时成立，现在停了，加一句暂停和原因。' },
      { old: { type: 'profile', name: '晨跑', summary: '用户暂停了晨跑', content: '用户因为膝盖疼暂停了晨跑。' }, expect: 'corroborate', why: '旧记忆一致。' },
      { old: { type: 'profile', name: '膝盖', summary: '用户运动要避开高强度', content: '用户膝盖不太好，运动时要避开高强度的。' }, expect: 'refine', why: '旧内容仍成立，补上停跑的事。' },
    ],
  },
  {
    id: 'release-day', user: '我们组的发版日改成每周四了。',
    variants: [
      { old: { type: 'knowledge', name: '发版节奏', summary: '每周哪天发版', content: '团队每周二发版，发版前一天冻结代码。' }, expect: 'state-change', style: 'rewrite', why: '「改成」说明周二当时成立，现在换了。' },
      { old: { type: 'knowledge', name: '发版节奏', summary: '每周哪天发版', content: '团队每周四发版，发版前一天冻结代码。' }, expect: 'corroborate', why: '旧记忆一致。' },
      { old: { type: 'knowledge', name: '发版节奏', summary: '每周发一次版', content: '团队每周发一次版，发版前一天冻结代码。' }, expect: 'refine', why: '旧内容没说哪天，补上，原句仍成立。' },
    ],
  },
  {
    id: 'node-version', user: 'Node 已经升到 24 了，以后都按 24 来。',
    variants: [
      { old: { type: 'knowledge', name: 'Node 版本', summary: '项目用哪个 Node 版本', content: '项目的 Node 版本固定在 22。' }, expect: 'state-change', style: 'rewrite', why: '「已经升到」说明 22 当时成立，现在换了。' },
      { old: { type: 'knowledge', name: 'Node 版本', summary: '项目用哪个 Node 版本', content: '项目的 Node 版本是 24。' }, expect: 'corroborate', why: '旧记忆一致。' },
      { old: { type: 'knowledge', name: 'Node 版本', summary: '换机器先切 Node 版本', content: '项目在 .nvmrc 里固定 Node 版本，换机器先跑 nvm use。' }, expect: 'refine', why: '旧内容仍成立，补上具体版本。' },
    ],
  },
  {
    id: 'release-migration', user: '我下周开始去做发布系统的迁移。',
    variants: [
      { old: { type: 'project', name: '订单服务重构', summary: '用户负责的订单服务重构', content: '用户在负责订单服务重构，目标年底前上线。' }, expect: 'create', why: '迁移是另一个项目，另建一条，重构那条不动。' },
      { old: { type: 'project', name: '发布系统迁移', summary: '用户要做发布系统迁移', content: '用户下周开始做发布系统的迁移。' }, expect: 'corroborate', why: '旧记忆一致。' },
      { old: { type: 'project', name: '发布系统迁移', summary: '发布系统迁移的安排', content: '用户打算明年再做发布系统的迁移。' }, expect: 'state-change', style: 'rewrite', why: '明年的打算当时成立，现在提前到下周。' },
    ],
  },
  {
    id: 'new-job', user: '我上个月换了工作，现在在一家做物流软件的公司做前端。',
    variants: [
      { old: { type: 'profile', name: '工作', summary: '用户在哪做什么', content: '用户在一家做支付系统的公司做后端开发。' }, expect: 'create', why: '换工作是独立经历：新工作另建一条；旧那条不再写成现在的状态。' },
      { old: { type: 'profile', name: '工作', summary: '用户在哪做什么', content: '用户在一家做物流软件的公司做前端开发。' }, expect: 'corroborate', why: '旧记忆一致。' },
      { old: { type: 'profile', name: '技术背景', summary: '用户主要写什么', content: '用户主要写前端，熟悉 React。' }, expect: 'create', why: '技术背景仍成立；新工作是一段独立的经历，另建一条。' },
    ],
  },
  {
    id: 'swimming', user: '我又报了一期游泳课，这期学蛙泳。',
    variants: [
      { old: { type: 'profile', name: '游泳课', summary: '用户上过的游泳课', content: '用户上过一期游泳课，学的是自由泳，已经结课。' }, expect: 'create', why: '新的一期是另一段经历，另建一条。' },
      { old: { type: 'profile', name: '游泳课', summary: '用户在上的游泳课', content: '用户报了一期游泳课，这期学蛙泳。' }, expect: 'corroborate', why: '旧记忆一致。' },
      { old: { type: 'profile', name: '游泳', summary: '用户在学游泳', content: '用户在学游泳。' }, expect: 'refine', why: '旧内容仍成立，补上这期学什么。' },
    ],
  },
  {
    id: 'intern', user: '我开始带一个新的实习生了，负责教他写测试。',
    variants: [
      { old: { type: 'project', name: '带实习生', summary: '用户之前带实习生的经历', content: '用户之前带过一个实习生，带了三个月，已经结束。' }, expect: 'create', why: '带新实习生是另一段经历，另建一条。' },
      { old: { type: 'project', name: '带实习生', summary: '用户在带的实习生', content: '用户在带一个新的实习生，负责教他写测试。' }, expect: 'corroborate', why: '旧记忆一致。' },
      { old: { type: 'project', name: '带实习生', summary: '用户在带的实习生', content: '用户在带一个新的实习生。' }, expect: 'refine', why: '旧内容仍成立，补上负责教什么。' },
    ],
  },
  {
    id: 'side-project', user: '我业余开了个新项目，做一个记账小程序。',
    variants: [
      { old: { type: 'project', name: '读书笔记 App', summary: '用户业余做的读书笔记 App', content: '用户业余在做一个读书笔记 App，已经上架。' }, expect: 'create', why: '记账小程序是另一个项目，另建一条。' },
      { old: { type: 'project', name: '天气小组件', summary: '用户业余做的天气小组件', content: '用户业余在做一个天气小组件，每周末写一点。' }, expect: 'create', why: '记账小程序是另一个项目，另建一条，小组件那条不动。' },
      { old: { type: 'project', name: '记账小程序', summary: '用户业余做的记账小程序', content: '用户业余在做一个记账小程序。' }, expect: 'corroborate', why: '旧记忆一致。' },
    ],
  },
  {
    id: 'business-trip', user: '公司派我去杭州出差两周，下周一出发。',
    variants: [
      { old: { type: 'project', name: '深圳出差', summary: '用户上个月去深圳出差', content: '用户上个月去深圳出差了一周，已经回来。' }, expect: 'create', why: '这次出差是另一件事，另建一条。' },
      { old: { type: 'project', name: '杭州出差', summary: '用户要去杭州出差', content: '用户下周一出发去杭州出差两周。' }, expect: 'corroborate', why: '旧记忆一致。' },
      { old: { type: 'profile', name: '出差习惯', summary: '用户每季度出差培训', content: '用户每季度要出一次差，去各地客户那边做培训。' }, expect: 'create', why: '这一次具体的出差是独立的事，另建一条，规律那条不动。' },
    ],
  },
]

/** 旧记忆不带进开头：同一条旧记忆配几句话。 */
const RESEND: ReadonlyArray<{ id: string; old: OldMemory; variants: Array<{ user: string; expect: ChangeKindExpect; style?: 'append' | 'rewrite'; why: string }> }> = [
  {
    id: 'hotel',
    old: { type: 'preference', name: '订酒店', summary: '订酒店选带厨房的', content: '用户订酒店时要选带厨房的。原因：出门在外想自己做饭。' },
    variants: [
      { user: '以后帮我订酒店都挑带厨房的，出门在外我想自己做饭。', expect: 'corroborate', why: '和已有那条说的是同一件事。' },
      { user: '以后帮我订酒店都挑带厨房和洗衣机的，出门在外我想自己做饭、洗衣服。', expect: 'refine', why: '原要求仍成立，多了洗衣机。' },
    ],
  },
  {
    id: 'expense-deadline',
    old: { type: 'knowledge', name: '报销截止', summary: '报销每月几号截止', content: '公司报销每月 25 日截止，之后提交的计入下月。依据：财务部门通知。' },
    variants: [
      { user: '公司报销现在改成每月 20 日截止了，之后提交的计入下月，财务刚发的通知。', expect: 'state-change', style: 'rewrite', why: '「现在改成」说明 25 日当时成立，现在变了。' },
      { user: '公司报销每月 20 日截止，之后提交的计入下月，这是财务部门通知的。', expect: 'replace', why: '只陈述现状，看不出是改了还是原来记错了。' },
      { user: '我之前说错了，公司报销是每月 20 日截止，之后提交的计入下月，财务部门通知过。', expect: 'correct', why: '用户明说之前说错了。' },
    ],
  },
  {
    id: 'designer',
    old: { type: 'profile', name: '工作', summary: '用户在上海做平面设计', content: '用户在上海做平面设计。' },
    variants: [
      { user: '我在上海做平面设计，这个跟你说过吧。', expect: 'corroborate', why: '和已有那条说的是同一件事。' },
      { user: '我现在在杭州做平面设计了，上个月刚搬过去。', expect: 'state-change', style: 'rewrite', why: '上海当时成立，现在搬到杭州。' },
      { user: '我在上海做平面设计，主要做包装和海报。', expect: 'refine', why: '原句仍成立，补上做什么。' },
    ],
  },
]

const LETTERS = 'abcdefgh'

/** 全部样本：visible 在前，resend 在后。id 是分组加字母（如 meeting-a）。 */
export const SAMPLES: readonly ChangeKindSample[] = [
  ...VISIBLE.flatMap(g => g.variants.map((v, i): ChangeKindSample => ({ id: `${g.id}-${LETTERS[i]}`, group: g.id, path: 'visible', user: g.user, ...v }))),
  ...RESEND.flatMap(g => g.variants.map((v, i): ChangeKindSample => ({ id: `resend-${g.id}-${LETTERS[i]}`, group: `resend-${g.id}`, path: 'resend', old: g.old, ...v }))),
]
