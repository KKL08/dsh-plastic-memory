import { assertIsolated } from './home-guard.ts'

// 每个 project 的第一个 setup：测试文件导入前核对家目录那组变量都在本轮隔离根之内，不在就抛错，这个文件一条都不跑。
assertIsolated()
