// 设置页保存用的公共动作：底栏的「保存」和它弹出的「保存这些改动？」确认框。
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { expect } from 'vitest'
import type { FakeConfigForm } from './config-form.fake.ts'

/** 底栏的「保存」按钮。 */
export const save = () => screen.getByRole('button', { name: '保存' })

/** 点「保存」后弹出的确认框。 */
export const saveDialog = () => screen.getByRole('dialog', { name: '保存这些改动？' })

/** 确认框里列的改动，逐行。 */
export const confirmLines = () => within(saveDialog()).getAllByRole('listitem').map(el => el.textContent)

/** 在确认框里点「保存」。 */
export async function clickDialogSave() {
  await act(async () => { fireEvent.click(within(saveDialog()).getByRole('button', { name: '保存' })) })
}

/** 点「保存」，再在确认框里点「保存」，等到配置写了一次。 */
export async function clickSave(form: FakeConfigForm) {
  const before = form.calls.length
  fireEvent.click(save())
  await clickDialogSave()
  await waitFor(() => { expect(form.calls.length).toBe(before + 1) })
}
