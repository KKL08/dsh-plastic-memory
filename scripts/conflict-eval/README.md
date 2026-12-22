# 冲突复现评估

用一组固定的虚构题目检查体检的语义扫描：四种发现（矛盾、漏记的变化、例外、依据已变）各报得准不准，没问题的题会不会被硬凑出问题。

## 运行

需要 `DEEPSEEK_API_KEY` 和网络。在仓库根目录：

```bash
DEEPSEEK_API_KEY=... bash scripts/conflict-eval/run.sh
```

脚本在临时的隔离目录里装上钉版宿主，用宿主的默认模型逐题调用现有的语义扫描。key 只经环境变量交给宿主，不写进任何文件。逐题的原始响应和评分写到 `output/conflict-eval/`（已忽略，不进仓库），终端只打印汇总；有调用失败的轮时，接着按宿主错误码和原因归并打出几行带次数（如 `AUTH ×20`），GitHub 上也看得到。GitHub 上的 `conflict evaluation` 工作流只能手动触发，跑同一个脚本。

两个可选的环境变量用来对照规则多时的情形，都跟在命令前面：

- `CONFLICT_EVAL_PAD=on`：给每道带指令文件的题在第一份文件后面垫上不相干的规则，直到全部规则超过按批挑选规则的阈值（垫到阈值的两倍）；也可以写一个字节数。
- `CONFLICT_EVAL_ROUTING=off`：不按批挑选，每批照旧带上全部规则。

另有两个变量用来量同一题前后报得稳不稳，同样跟在命令前面：

- `CONFLICT_EVAL_ROUNDS=20`：每题顺序跑 20 轮，每轮单独计时，不并发。缺省 1 轮。
- `CONFLICT_EVAL_CASES=T1,T2`：只跑列出的题，逗号分隔题目 id。缺省全跑。

这几个变量（包括 `CONFLICT_EVAL_PAD`）的值不合法，或列了不存在的题时，脚本在装宿主之前打出原因，以 1 退出。

多轮时每轮在 `results` 里是一行（`round` 是第几轮），`summary` 和 `targets` 把各轮当作各自的观测来数。`cases` 逐题给出轮数：`hits` 是报对的轮数（纵向矛盾题要报对每个预期目标，其余题要报出期望的类别），`falsePositives` 是报了别的类别或多报了目标的轮数，`failures` 是调用失败的轮数；`misses` 是漏报的轮数，不含失败的轮，按原始响应里关于该报记忆的条目拆成三种：`asException` 把该报的记忆报成了例外；`ruleUnmatched` 报了纵向矛盾，但写的规则编号不在这一批带出的规则里，被解析丢掉；`unreported` 是其余的漏报，原始响应里没有能认出的这两种条目，包括条目格式不合被丢掉的。三种原因只对纵向矛盾题有意义。

判定每题报得稳不稳按 `cases` 读：命中率 = `hits /(rounds − failures)`，它分题、不含失败轮，按 `targetMemoryIds` 计。`targets`、`summary`、`verticalContradictions` 把失败轮算作漏报；`summary`、`verticalContradictions` 按类别计，不看 `targetMemoryIds`，只作参考。N1 的记忆和规则说法一致，模型报冗余是合理的答案，所以 N1 的误报只看 `results` 里它报成矛盾（`predicted` 含 `contradiction`）的轮数。

同一模型、同样的填充下各跑一次，比较报告里的 `targets`、`summary` 的误报和 `routing.tokens`。`targets` 按目标计分：纵向矛盾题里，题目的记忆和题目自己的每条规则配成一个预期目标（题目写了 `targetMemoryIds` 的，只取它列出的记忆）；`hits` 是报对的预期目标，`misses` 是漏报的，`extras` 是多报的（报在填充规则或别的规则上的矛盾，以及不该有纵向矛盾的题里报出的）。按类别的 `summary` 留作辅助。`routing` 里另记三个比例：`zeroHitMemberRatio` 是没命中任何规则的记忆占比，`zeroHitBatchRatio` 是至少有一条这种记忆的批占比，`trimmedBatchRatio` 是带出的规则少于全带的批占比。每题的 `routing.carriedRules` 是这一题带出的规则，`targets.extraTargets` 列出多报的目标。

不带 key 的部分在常规测试里：`tests/wiring/build/conflict-eval.spec.ts` 检查题目格式、覆盖面和评分规则。

## 题目与评分

题目在 `tests/fixtures/conflict-eval.ts`，每题有输入（记忆、指令文件片段）、期望的发现和一句期望结论。一题里混着不该报的记忆时，用 `targetMemoryIds` 写明该报哪几条。语义扫描给不出期望答案的题（依据已变由规则层判，复查全局默认也不在语义扫描的输出里）标 `isOutsideSemanticLayer`：它们不计入任何计分（`summary`、`targets`、`verticalContradictions`、`cases` 都不含），每轮原始行照旧留在 `results`，报告另列一栏 `outsideSemanticLayer`，按类型数出每题每轮解析后留下的发现（被解析丢掉的条目只在 `results[].responses` 的原始响应里），供人工看；这几题调用失败的轮也记在这一栏，同样让脚本以非零码退出。当前的扫描提示词不带记录时间，所以时间写在记忆正文里。

按题计数：命中率是 TP/(TP+FN)，误报率是 FP/(FP+TN)；把一类错报成另一类，既算前一类漏报，也算后一类误报。只认模型输出的类型，不按说明文字改判。在这几项按类别的计数里，模型调用失败记作失败、也算漏报（逐题的 `cases` 不算，见上文），有失败时脚本以非零码退出；分数低于阈值只在报告里标出；某类这次没有正例或没有反例时，命中率或误报率算不出，`passed` 为 null，终端汇总表显示 `not judged`。

阈值在 `thresholds.ts`，按改造后应该做到的水平写定：矛盾命中率不低于 90%，其余三类不低于 80%，各类误报率不超过 5%。题量小，实际上每类都要全对；这是明确案例的回归门槛，不代表真实使用中的比例。

评分只判类别。建议的内容对不对（比如该不该复查全局默认、给出的指令文件改动文本是否正确）要对照报告里的期望结论人工看。
