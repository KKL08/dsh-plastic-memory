import { describe, expect, it, vi } from 'vitest'
import { stubPrototype } from './test-utils.tsx'

// 组件测试的公共设置在每条用例结束后把全局状态还原干净；装在原型和 navigator 上的替身留下来，那条用例失败。

describe('原型和 navigator 上留下的替身', () => {
  it.fails('Element.prototype 上留着 scrollIntoView：用例在结束时失败', () => {
    Element.prototype.scrollIntoView = () => {}
  })

  it.fails('HTMLElement.prototype 上留着 scrollIntoView：用例在结束时失败', () => {
    HTMLElement.prototype.scrollIntoView = () => {}
  })

  it.fails('HTMLElement.prototype 上留着 scrollWidth：用例在结束时失败', () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollWidth', { configurable: true, get: () => 900 })
  })

  it.fails('navigator 上留着 clipboard：用例在结束时失败', () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => {} } })
  })

  it('上面几条留下的替身没有带进后面的用例', () => {
    expect(Object.hasOwn(Element.prototype, 'scrollIntoView')).toBe(false)
    expect(Object.hasOwn(HTMLElement.prototype, 'scrollIntoView')).toBe(false)
    expect(Object.hasOwn(HTMLElement.prototype, 'scrollWidth')).toBe(false)
    expect('clipboard' in navigator).toBe(false)
  })
})

// 下面两条依赖先后顺序：前一条装 spy、换全局、开假计时器，后一条核对用例之间都已还原。
describe('vi 的替身、全局和计时器', () => {
  const matchMedia = globalThis.matchMedia

  it('用例里装 spy、换全局、开假计时器', () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ width: 7 } as DOMRect)
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    vi.useFakeTimers()
    expect(document.createElement('div').getBoundingClientRect().width).toBe(7)
    expect(globalThis.matchMedia).not.toBe(matchMedia)
    expect(vi.isFakeTimers()).toBe(true)
  })

  it('下一条用例开始时都已还原', () => {
    expect(document.createElement('div').getBoundingClientRect().width).toBe(0)
    expect(globalThis.matchMedia).toBe(matchMedia)
    expect(vi.isFakeTimers()).toBe(false)
  })
})

// 下面两条依赖先后顺序：前一条往本地存储写，后一条核对用例之间已经清空。
describe('本地存储', () => {
  it('用例里写入本地存储', () => {
    localStorage.setItem('pm-test-setup-probe', '1')
    expect(localStorage).toHaveLength(1)
  })

  it('下一条用例开始时本地存储是空的', () => {
    expect(localStorage).toHaveLength(0)
  })
})

// 下面两条依赖先后顺序：前一条用 stubPrototype 装替身，后一条核对原型已经回到原样。
describe('stubPrototype', () => {
  const hidden = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'hidden')

  it('用例里装上的替身生效', () => {
    stubPrototype(Element.prototype, 'scrollIntoView', { value: () => {} })
    stubPrototype(HTMLElement.prototype, 'hidden', { get: () => true })
    expect(Object.hasOwn(Element.prototype, 'scrollIntoView')).toBe(true)
    expect(document.createElement('div').hidden).toBe(true)
  })

  it('用例结束后还原：原来没有的删掉，原来有自有描述符的放回原描述符', () => {
    expect(Object.hasOwn(Element.prototype, 'scrollIntoView')).toBe(false)
    expect(Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'hidden')).toEqual(hidden)
    expect(document.createElement('div').hidden).toBe(false)
  })
})
