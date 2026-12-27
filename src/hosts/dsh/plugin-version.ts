import { readFile } from 'node:fs/promises'

/** 本插件的包版本。源码（src/hosts/dsh/）和发布包（lib/hosts/dsh/）到包根的层数一样。 */
export async function readPluginVersion(): Promise<string> {
  const manifest = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string }
  return manifest.version
}
