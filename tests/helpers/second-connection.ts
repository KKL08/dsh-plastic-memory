import { DatabaseSync } from 'node:sqlite'

/**
 * 在存储层已经开着的原话库、向量库上另开一条连接。日志模式用和存储层一样的 TRUNCATE：
 * 缺省的 DELETE 每次提交都要删日志文件，而存储层的连接一直开着它，Windows 上就报 disk I/O error。
 */
export function secondConnection(path: string): DatabaseSync {
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = TRUNCATE')
  return db
}
