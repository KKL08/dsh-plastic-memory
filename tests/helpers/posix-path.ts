import { sep } from 'node:path'

/** 本机路径换成正斜杠写法：断言、基准文件里的相对路径统一写成 `a/b.md`，Windows 上的反斜杠先过这里再比。 */
export const posixPath = (path: string): string => path.split(sep).join('/')
