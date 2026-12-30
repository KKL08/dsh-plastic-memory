import { describe, expect, it } from 'vitest'
import { lostInMerge } from '../../src/governance/merge-check.ts'
import { SECRET_MASK } from '../../src/secrets.ts'

const text = (content: string, name = '', summary = '') => ({ content, name, summary })
const missing = (before: string, after: string) => lostInMerge([text(before)], text(after))

describe('合并对照', () => {
  it('逐个成员取名称、摘要和正文，允许换字段、换大小写和全半角', () => {
    const members = [text('部署', 'ＡＰＩ', '２２：００'), text('readFile', '库', 'src/main.ts')]
    expect(lostInMerge(members, text('api', '22:00 src/main.ts', 'readfile'))).toEqual([])
    expect(lostInMerge(members, text('部署')).sort()).toEqual(['API', '22:00', 'readFile', 'src/main.ts'].sort())
  })

  it('日期、时间、小数和分数按整个数比较，去掉行首序号', () => {
    expect(missing('  1. 用 0.4.1\n2、在 2025-03-04 的 22:00\n3) 取 1/2', '0.4.11 2025-03-05 22:01 1/20')).toEqual(['0.4.1', '2025-03-04', '22:00', '1/2'])
  })

  it.each([
    ['首期 2025-09-07', '首期 2025 年 9 月 7 日'],
    ['２０２５／９／７', '2025-09-07'], ['9 月 7 日', '09/07'], ['09-07', '9月7日'],
    ['Deadline 09/07.', '截止 9月7日'], ['Do not `deploy`', 'Do not deploy'], ['勿提交', '勿`提交`'],
    ['会议在 7-9', '会议在 7 月 9 日'], ['会议在 7/9', '会议在 7-9'],
    ['重量 20-30kg', '重量 20 到 30 千克'], ['总数 10-20', '总数 10 至 20'],
    ['耗时 5ms-10ms', '耗时 5 到 10 毫秒'], ['日期 2025 年 9 月 7 日', '日期 2025/9/7'],
    ['访问 `/opt/store/`', '访问 /opt/store'], ['访问 `/opt/store`', '访问 /opt/store/'],
    ['窗口 09：05-11:30', '窗口 9:05 至 11:30'], ['数量 3-5 件', '数量 3 到 5 件'],
    ['版本 v0.4.1', '版本 0.4.1'], ['版本 0.4.1', '版本 V0.4.1'],
    ['００１,２００ms', '1200 毫秒'], ['使用 1.5GB', '使用 1.5 GB'], ['内存 16 GB', '内存 16GB'],
    ['①编译②检查\n（3）发布', '编译检查后发布'], ['步骤：1、校验 2、保存', '校验后保存'], ['1、校验 2、保存', '校验后保存'],
    ['API：/var/log/', 'API 见 /var/log'], ['执行 `make test`', '命令：make test'],
    ['路径 /data/v12/', '路径 /data/V12'], ['网址 https://docs.test/v1/', '网址 https://docs.test/v1。'],
  ])('「%s」和「%s」的数值或标识相同', (from, to) => {
    expect(missing(from, to)).toEqual([])
  })

  it.each([
    ['上限 10、下限 2', '下限 2', '10'], ['Deadline 09/07.', '9 人，7 项', '09/07'],
    ['日期 2025-03-09', '2025 条，3 次，9 人', '2025-03-09'],
    ['日期 03/09', '3月10日', '03/09'], ['有 12 组', '有 12-03 的记录', '12'],
    ['数量 3-5 件', '数量 3 件', '5'], ['时刻 22:00', '时刻 22:01', '22:00'],
    ['使用 v0.4.1', '使用 v0.4.10', '0.4.1'], ['值 1.05', '值 1.5', '1.05'],
    ['签名 HMAC-SHA256', '签名已配置', 'HMAC-SHA256'], ['保存 256 条', '签名 HMAC-SHA256', '256'],
    ['数量 35-40', '数量 35', '40'], ['耗时 5ms-10ms', '耗时 10 毫秒', '5'],
    ['使用 v2', '使用 2', 'v2'], ['目录 /v01/files', '目录 /v1/files', '/v01/files'],
    ['文档 https://docs.test/a2', '文档见首页', 'https://docs.test/a2'],
  ])('「%s」改成「%s」只报丢失的整项', (from, to, loss) => {
    expect(missing(from, to)).toEqual([loss])
  })

  it('保留相对路径和点文件，网址换查询参数、反引号里的标识变成复合词都算丢失', () => {
    expect(missing('../app .env', './app env')).toEqual(['../app', '.env'])
    expect(missing('https://example.org/?env=prod', 'https://example.org/?env=test')).toEqual(['https://example.org/?env=prod'])
    expect(missing('用 `build`', '用 build-all')).toEqual(['build'])
  })

  it('家目录和根目录不是同一路径，邮箱里出现的片段不算整个标识', () => {
    expect(missing('/data/app', '~/data/app')).toEqual(['/data/app'])
    expect(missing('~/data/app', '/data/app')).toEqual(['~/data/app'])
    expect(missing('`build`', 'user@build build@example.com')).toEqual(['build'])
  })

  it('先遮盖再取数字和标识，丢掉的密码不会拆成明文片段', () => {
    expect(missing('ｐａｓｓｗｏｒｄ：Ａｂｃ１２３４５ｘｙｚ', '改写')).toEqual([SECRET_MASK])
    expect(missing('ｐａｓｓｗｏｒｄ＝Ａｂｃ１２３４５ｘｙｚ', '改写')).toEqual([SECRET_MASK])
  })

  it('中文列表序号后可以紧接正文，小数仍按整个数对照', () => {
    expect(missing('1.提交\n2)核对\n3.14 是近似值', '提交后核对')).toEqual(['3.14'])
  })

  it.each(['https://example.org/x', '/etc/app', 'src/index.ts', 'ENV_VAR', 'user@site', 'key:value', 'readFile', 'SDK', 'v2', 'a-b2'])('标识 %s 只留前缀或多一个字母都算丢失', word => {
    expect(missing(word, word + 's')).toContain(word)
    expect(missing(word, word.slice(0, -1))).toContain(word)
  })

  it('反引号里按整段认，普通单词和纯字母连字符词可以改写', () => {
    expect(missing('用 `git status` 和 `build`', 'git show status rebuild')).toEqual(['git status', 'build'])
    expect(missing('用 `git status`', '运行 git status。')).toEqual([])
    expect(missing('Write Chinese. Use well-known Docker： images.', '换种说法')).toEqual([])
  })

  it.each(['别', '，别', ' 别', '请别', '就别', '都别', '也别', '千万别'])('在「%s」里能认出禁止词', lead => {
    expect(missing(lead + '部署', '分别部署')).toEqual(['别部署'])
  })

  it.each([
    ['不应当发版', '应当发版', '不应当发版'], ['不直接提交', '直接提交', '不直接提交'],
    ['请别自动发布', '可自动发布', '别自动发布'], ['勿清理缓存', '清理缓存', '勿清理缓存'],
    ['不能公开', '能公开', '不能公开'], ['不要删除', '要删除', '不要删除'],
    ['不要删除缓存', '删除缓存', '不要删除'], ['不能公开', '公开', '不能公开'], ['不得直接提交', '直接提交', '不得直接'],
    ['禁止改名，禁止删除', '禁止改名，可以删除', '禁止删除'],
    ['报告禁止公开，不含附件', '报告可以对外发布，不含附件', '禁止'], ['禁止公开，禁止转发', '不能公开，可以外传', '禁止'],
    ['不要删除 2025 年的备份', '删除 2025 年的备份', '不要删除'], ['不能覆盖3号机', '覆盖3号机', '不能覆盖'],
    ['Do not `deploy`', 'deploy', 'not deploy'], ['不`提交`', '提交', '不 提交'],
    ['Do not upload', 'Upload', 'not upload'], ['Don’t sync', 'Sync', "Don't sync"],
    ['Never export', 'Never print, export instead', 'Never export'],
  ])('「%s」的否定在「%s」里被删掉时拦截', (from, to, marker) => {
    expect(missing(from, to)).toEqual([marker])
  })

  it.each([
    ['别自动发布', '改为人工上线'], ['不直接提交', '直接提交需审批，默认勿直接提交'],
    ['禁止写入', '不允许写入'], ['不要删除缓存', '禁止删除缓存'], ['禁止公开', '不能公开'],
    ['一次不能超过 5000 条', '一次最多 5000 条，超过会超时'], ['不得低于 3 台', '至少 3 台，低于就告警'], ['禁止公开，不含附件', '不能公开，不含附件'], ['能不能导出', '可以导出，能不能导入另说'], ['要不要重启', '改完要重启'], ['Do not run', 'Use a runner'], ["Don't send", 'Send locally, never send remotely'],
    ['不能 不要 别 仅 应当 除了 例外', '换个说法'], ['务必确认', '必须确认'],
  ])('「%s」换说法或保留否定为「%s」时放行', (from, to) => {
    expect(missing(from, to)).toEqual([])
  })

  it('负数变成正数算丢失，区间、日期和列表符号里的短横线不当负号', () => {
    expect(missing('温度 -5 度', '温度 5 度')).toEqual(['-5'])
    expect(missing('温度设为-5度', '温度设为5度')).toEqual(['-5'])
    expect(missing('温度 -5 度', '温度设为−5 度')).toEqual([])
    expect(missing('3天-5天，3 个月-5 个月', '3 到 5 天，3 到 5 个月')).toEqual([])
    expect(missing('- 5 次，3-6 天，2025-03-01', '5 次，3 到 6 天，2025年3月1日')).toEqual([])
  })

  it('大写的限制词按组比，网址和反引号里的整段仍按标识比', () => {
    expect(missing('MUST NOT deploy', 'Never deploy')).toEqual([])
    expect(missing('ALWAYS confirm, approval REQUIRED', 'Must confirm')).toEqual(['ALWAYS'])
    expect(missing('Approval REQUIRED', 'Must confirm')).toEqual([])
    expect(missing('Read /docs/ONLY and `NEVER`', '仅禁止')).toEqual(['NEVER', '/docs/ONLY'])
  })

  it('两边都排除会误认的词和英文子串，必须和禁止分开判', () => {
    const ordinary = '特别 分别 类别 不仅 不得不 要不要 mustang excepted commonly'
    expect(missing(ordinary, '改写')).toEqual([])
    expect(missing('禁止 必须 仅 除非', ordinary).sort()).toEqual(['禁止', '必须', '除非'].sort())
    expect(missing('只能', ordinary)).toEqual(['只能'])
    expect(missing('must not deploy', 'never deploy')).toEqual([])
    expect(missing('must deploy', 'must not deploy')).toEqual(['must'])
  })

  it.each([
    ['禁止', '严禁 不准 不许 不允许 切勿 请勿 must_not never not_allowed'],
    ['必须', '务必 must required'],
    ['只能', '只允许 only'],
    ['除非', 'unless'],
  ])('「%s」同组的中英文可以互换', (word, alternatives) => {
    for (const other of alternatives.split(' ')) {
      const synonym = other.replace('_', ' ')
      expect(missing(word, synonym)).toEqual([])
      expect(missing(synonym, word)).toEqual([])
      expect(missing(synonym, '改写')).toEqual([synonym])
    }
  })

  it('重复的只报一次，缺项遮盖后最多列五个', () => {
    expect(missing('`password=Abc12345xyz`', '删除密码').join()).toContain(SECRET_MASK)
    expect(missing('`password=Abc12345xyz`', '删除密码').join()).not.toContain('Abc12345xyz')
    expect(missing('1 1 2 3 4 5 6', '全丢了')).toEqual(['1', '2', '3', '4', '5'])
  })
})
