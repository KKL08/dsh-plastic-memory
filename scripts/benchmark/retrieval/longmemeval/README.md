[English](README.en.md)

# 检索效果评测

这是 dsh-plastic-memory 检索效果的评测脚本。答题模型用插件的 `memory_search` 工具查历史对话，脚本统计它能不能找到答题需要的会话，再看模型拿着检索结果能答对多少题。

## 数据集

用的是公开数据集 LongMemEval-S：500 道题，每题带一段约 50 个会话的历史对话。470 道题的答案在其中一个或几个会话里，这些会话称为证据会话；另外 30 道是拒答题，正确做法是说明没有相关信息。脚本给每道题单独建一个检索库，把这道题的历史对话收录进去。

## 评测配置

- 检索：插件自己的 `memory_search`，关键词和向量两路检索后融合排序
- 向量模型：OpenAI `text-embedding-3-large`，3072 维
- 答题模型：DeepSeek `deepseek-flash`，开思考，推理强度 high；读题后自己写检索调用，再读检索结果作答。答题提示词使用 LongMemEval 官方的逐步推理模板，在指令部分末尾加一句：检索结果里没有所需信息时直接说明
- 原话额度：每题最多给模型 20,000 token 原话，由这题的各条检索调用平分
- 判分模型：OpenAI `gpt-6.3-astra`，推理强度 medium；使用 LongMemEval 官方判分模板，每题一个独立请求

## 指标

- **检索**：把一题里各条检索调用排出的前 k 名会话合起来。Recall Any@k 是其中有任一证据会话的题所占的比例，k 取 1、3、5、10；Recall All@k 是其中包含全部证据会话的题所占的比例，k 取 5、10。只算 470 道有答案的题。
- **答题**：判分模型逐题判对错，给出全部 500 题、各题型和拒答题的答对率，附 95% Wilson 置信区间。

## 准备数据

数据不随仓库分发，请到 LongMemEval 官方数据集页面下载 `longmemeval_s_cleaned.json`：<https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned>。脚本读入前会核对文件的 sha256，应为 `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442`。

## 密钥

密钥只从环境变量读取：

- `DEEPSEEK_API_KEY`：`query`、`answer` 两步
- `OPENAI_API_KEY`：`vectors`、`judge` 两步

## 运行

需要 Node 24.9 以上。在仓库根目录运行 `pnpm install` 装好依赖，然后：

```bash
node scripts/benchmark/retrieval/longmemeval/run.ts <step> --data <longmemeval_s_cleaned.json> --out <输出目录> [--ids a,b] [--concurrency n] [--keyword-only]
```

按下表顺序逐步运行，或用 `all` 一次跑完：

| 步骤 | 做什么 |
|---|---|
| `query` | 答题模型读问题，用插件自己的 `memory_search` 工具定义写出检索调用 |
| `vectors` | 给历史对话的每个原话段和 `query` 一步写出的检索词生成向量，存进本地缓存 |
| `search` | 每题建库，按顺序执行这题的全部调用，记录交给模型的检索结果和每条调用的会话排名 |
| `answer` | 答题模型读检索结果作答 |
| `judge` | 判分模型逐题判对错 |
| `score` | 打印检索成绩；有判分结果时再打印答对率 |

- `--ids a,b`：只跑指定的题，题号用逗号分隔。
- `--concurrency n`：调用模型的步骤同时处理的题数，缺省 16。`search` 始终逐题运行。
- `--keyword-only`：只用关键词检索。配合 `search` 或 `all` 使用，`all` 会跳过 `vectors` 一步。开不开向量的结果请放在不同的输出目录；要让两次用同一批检索调用，先把 `query.jsonl` 复制到新目录。

每步逐题追加结果，中断后重跑同一步会跳过已完成的题。有题出错时，这一步最终报失败，重跑会重试这些题；用 `all` 时，后续步骤照常运行，命令最后以失败退出。

## 费用

全量 500 题，`deepseek-flash` 按错峰价约 8 元人民币，`gpt-6.3-astra` 约 3 美元，`text-embedding-3-large` 约 5 美元。

## 输出文件

都在 `--out` 指定的目录里，JSONL 文件每行对应一道题：

- `query.jsonl`：模型写出的工具调用和 token 用量。
- `vectors.jsonl`：每题的向量条数和 token 用量。
- `vectors.sqlite`：向量缓存，重跑不重复计费。
- `search.jsonl`：每条调用交给模型的检索结果、每条调用的会话排名，以及是否只用了关键词。
- `answer.jsonl`：模型的回答和 token 用量。
- `judge.jsonl`：判分模型的回复和判定。

数据里的会话编号会泄露哪个是证据会话，建库前一律换成 `sha256("anon:" + 编号)` 的前 24 个十六进制字符，输出文件里用的也是替换后的编号。

## 致谢

数据集和答题、判分模板来自 LongMemEval（MIT 许可）：<https://github.com/xiaowu0162/LongMemEval>。
