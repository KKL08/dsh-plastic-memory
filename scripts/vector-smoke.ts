/** 手动冒烟只发送下面的固定文本。地址填到接口根路径，凭据和返回向量都不打印。 */
import assert from 'node:assert/strict'
import { EmbeddingClient, embeddingInput } from '../src/vector/embedding.ts'
import { vectorSource } from '../src/vector/identity.ts'

const { OPENAI_BASE_URL, EMBEDDING_MODEL, OPENAI_API_KEY } = process.env
assert(OPENAI_BASE_URL && EMBEDDING_MODEL && OPENAI_API_KEY, '请设置 OPENAI_BASE_URL、EMBEDDING_MODEL、OPENAI_API_KEY')
// 带上维度，把协商也走一遍。
const source = vectorSource(OPENAI_BASE_URL, EMBEDDING_MODEL, 512)
assert(source, '请检查接口根地址')
const client = new EmbeddingClient(source, async () => OPENAI_API_KEY)
const texts = ['发布前检查', '上线前要核对哪些事项', '窗外正在下雨']
for await (const batch of client.embed(texts.map(embeddingInput), undefined)) {
  assert(batch.vectors, '接口拒收了单条输入')
  assert.equal(batch.vectors.length, texts.length)
  for (const vector of batch.vectors) {
    assert.equal(vector.length, batch.mode.dimensions)
    assert(Math.abs(Math.hypot(...vector) - 1) < 1e-5, '向量归一化失败')
  }
  console.log(`通过，${texts.length} 条，${batch.mode.dimensions} 维，${batch.mode.sendDimensions ? '指定维度' : '原生维度'}`)
}
