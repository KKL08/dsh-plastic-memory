import { defineConfig } from 'vitest/config'

// PM_SHIFT_CLOCK=1：把「现在」平移三年跑全量（见 tests/shift-clock.setup.ts），发版前手动跑一次，不进 CI
const shiftClock = process.env.PM_SHIFT_CLOCK === '1' ? ['tests/shift-clock.setup.ts'] : []
// 每个 project 的第一个 setup：测试文件导入前核对家目录那组变量都在本轮隔离根内（见 tests/home-guard.ts），不在就不跑这个文件。
const homeGuard = 'tests/home-guard.setup.ts'
// 服务端用例的 DSH_HOME 每个测试文件再各开一个目录（在隔离根里）。
// CI_TEST_TIMING=1（CI 单测步骤设）时再加逐秒采样，写到 test-results/（见 tests/ci-timing.setup.ts）
const isolateHome = [
  'tests/dsh-home.setup.ts',
  ...(process.env.CI_TEST_TIMING === '1' ? ['tests/ci-timing.setup.ts'] : []),
]

export default defineConfig({
  test: {
    // 超过 1 秒的用例在默认 reporter 里标出来，慢文件一眼可见
    slowTestThreshold: 1000,
    // CI 机器只有 4 核，不少用例的耗时接近默认的 5 秒上限，容易随机超时
    testTimeout: 20_000,
    // 任何测试文件导入前建本轮隔离根，把 HOME、XDG_*、DSH_HOME 等指进去，结束时查假家目录（见 tests/home-guard.ts）
    globalSetup: ['tests/home-guard.ts'],
    // setupFiles 按列表顺序跑，守卫排第一才先于别的 setup；这一项只在根配置生效，写在 project 里不起作用
    sequence: { setupFiles: 'list' },
    // 两个项目：服务端 tests/ 跑 Node；浏览器半侧 client/ 的组件测试跑 jsdom。
    projects: [
      { extends: true, test: { name: 'node', include: ['tests/**/*.spec.ts', 'tests/gui-commands-*.test.ts'], setupFiles: [homeGuard, ...shiftClock, ...isolateHome] } },
      {
        extends: true,
        test: {
          name: 'client', include: ['client/**/*.spec.{ts,tsx}'], environment: 'jsdom', setupFiles: [homeGuard, ...shiftClock, 'client/test-setup.ts'],
          // 每条用例开始前还原 vi.spyOn 的替身、撤掉 vi.stubGlobal 的全局（3.x 的还原也会清掉 vi.fn 的调用记录和后设的实现）；计时器、本地存储见 client/test-setup.ts
          restoreMocks: true,
          unstubGlobals: true,
        },
      },
    ],
    // Coverage stays opt-in (`pnpm test:coverage`); the plain `test` run never
    // writes to coverage/. lcov/html embed absolute paths, so the reports dir is
    // gitignored and excluded from publish.
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      reportsDirectory: 'coverage',
      include: ['src/**'],
    },
  },
})
