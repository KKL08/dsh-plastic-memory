import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { isDateMs } from '../record-schema.ts'
import { absolutePath, readContractFile, writeContractFile, type ContractRead } from './contract-file.ts'
import { ensureUserDir, userDir } from './user-pointer.ts'

const GRANTS_DIR = 'grants'

/**
 * 用户给一个宿主的授权（`<用户目录>/grants/<宿主名>.json`）：同意它使用哪一对记忆根和本机状态目录。只在本机，不跟着记忆根走。
 * 每件事的同意各占一项，缺哪一项就是没同意哪一件，不推测。
 * - memory：同意使用这份记忆。没有这一项就是已经撤销、还没清理完，位置留着给清理用。grantedAt 是毫秒时刻。
 */
const hostGrantSchema = z.looseObject({
  version: z.literal(1),
  host: z.string(),
  memoryRoot: absolutePath,
  localStateDir: absolutePath,
  memory: z.looseObject({ grantedAt: z.number().int().nonnegative().refine(isDateMs) }).optional(),
})
export type HostGrant = z.infer<typeof hostGrantSchema>

/** 授权文件的位置：报错文案里要给出它。 */
export const hostGrantPath = (host: string) => join(userDir(), GRANTS_DIR, `${host}.json`)

/** 里面写的宿主名和文件名对不上的，按读不到答。 */
export async function readHostGrant(host: string): Promise<ContractRead<HostGrant>> {
  return readContractFile(hostGrantPath(host), hostGrantSchema.refine(grant => grant.host === host, '宿主名和文件名对不上'))
}

/** 整份替换。只在用户刚确认之后写。 */
export async function writeHostGrant(value: HostGrant): Promise<void> {
  await ensureUserDir()
  await writeContractFile(hostGrantPath(value.host), value)
}

/** 本来就没有也算删成。 */
export async function deleteHostGrant(host: string): Promise<void> {
  await rm(hostGrantPath(host), { force: true })
}
