// client 组件测试的公共设置：jest-dom 断言，每个用例后卸载渲染树、把全局状态还原干净。
// vi.spyOn 的替身和 vi.stubGlobal 的全局由 vitest.config.ts 里 client 项目的 restoreMocks、unstubGlobals 还原（下一条用例开始前）；
// 计时器和本地存储在这里还原；原型上的替身由 test-utils.tsx 的 stubPrototype 在用例结束时还原，漏还原的由下面的守卫报出来。
import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { afterEach, beforeEach, vi } from 'vitest'
import { takeContractViolations } from './gateway.fake.ts'

/** 守卫核对的原型和 navigator 属性：jsdom 本身都没有这几个自有属性，用例结束时还在就是哪条用例装了没还原。测试里新装别的原型替身时补进来。 */
const GUARDED: Array<[owner: object, label: string, key: string]> = [
  [Element.prototype, 'Element.prototype', 'scrollIntoView'],
  [HTMLElement.prototype, 'HTMLElement.prototype', 'scrollIntoView'],
  [HTMLElement.prototype, 'HTMLElement.prototype', 'scrollWidth'],
  [navigator, 'navigator', 'clipboard'],
]

// onTestFinished 在所有 afterEach 之后、按注册的倒序执行：这里最先注册，所以排在用例里 stubPrototype 的还原和各文件 afterEach 之后核对。
// 先核对再删：报出漏还原的那条用例，同时不让替身带进同文件后面的用例。
beforeEach(({ onTestFinished }) => {
  onTestFinished(() => {
    const leaked = GUARDED.filter(([owner, , key]) => Object.hasOwn(owner, key))
    for (const [owner, , key] of leaked) Reflect.deleteProperty(owner, key)
    if (leaked.length > 0) throw new Error(`用例结束时替身没有还原：${leaked.map(([, label, key]) => `${label}.${key}`).join('、')}`)
  })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  localStorage.clear()
  // jsdom 29 移除 `<style>` 的祖先节点时不撤它的样式表（30 已修），卸载后整份插件样式留在 document.styleSheets 里，
  // 一个文件跑下来累积上万条规则，此后每次 getComputedStyle（getByRole 算无障碍名逐节点调）都要全部重套。
  // 表本身移不出列表，只能清空规则。
  for (const sheet of Array.from(document.styleSheets)) {
    if (sheet.ownerNode?.isConnected !== true) while (sheet.cssRules.length > 0) sheet.deleteRule(0)
  }
  // 假网关记下的契约违规：界面发了服务端会拒收的命令，或测试喂了真网关会判失败的回复。组件可能自己接住了失败，在这里让用例失败
  const violations = takeContractViolations()
  if (violations.length > 0) throw new Error(`不合契约：\n${violations.join('\n')}`)
})
