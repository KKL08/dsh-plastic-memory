[中文](README.md)

# Retrieval benchmark

This script benchmarks retrieval in dsh-plastic-memory. An answer model searches past conversations through the plugin's `memory_search` tool. The script checks whether those searches find the sessions needed to answer, then measures how many questions the model answers correctly from the search results.

## Dataset

The benchmark uses the public LongMemEval-S dataset: 500 questions, each with a history of about 50 chat sessions. For 470 of them the answer is in one or more sessions, called evidence sessions; the other 30 are abstention questions, where the right response is to say the information isn't there. The script builds a separate search index for every question and loads that question's history into it.

## Configuration

- Retrieval: the plugin's own `memory_search`, with keyword and vector search fused into one ranking
- Embedding model: OpenAI `text-embedding-3-large`, 3072 dimensions
- Answer model: DeepSeek `deepseek-flash`, thinking on, reasoning effort high. It reads the question, writes its own search calls, then answers from the results. The answer prompt is the official LongMemEval step-by-step template with one sentence added to the instructions: if the search results lack the information needed, say so directly
- Excerpt budget: up to 20,000 tokens of past-conversation text per question, split evenly across its search calls
- Judge model: OpenAI `gpt-6.3-astra`, reasoning effort medium; the official LongMemEval judge templates, one independent request per question

## Metrics

- **Retrieval**: for each question, the top k sessions from every search call the model made are pooled. Recall Any@k is the share of questions whose pool holds any evidence session, for k = 1, 3, 5 and 10; Recall All@k is the share whose pool holds all of them, for k = 5 and 10. Only the 470 answerable questions count.
- **Answering**: the judge model grades each answer. The script reports accuracy over all 500 questions, per question type and for abstention questions, with 95% Wilson confidence intervals.

## Getting the data

The data is not shipped with the repository. Download `longmemeval_s_cleaned.json` from the official LongMemEval dataset page: <https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned>. The script checks the file's sha256 before reading it; it should be `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442`.

## Keys

Keys are read from environment variables only:

- `DEEPSEEK_API_KEY`: the `query` and `answer` steps
- `OPENAI_API_KEY`: the `vectors` and `judge` steps

## Running

With Node 24.9 or later, run `pnpm install` at the repository root, then:

```bash
node scripts/benchmark/retrieval/longmemeval/run.ts <step> --data <longmemeval_s_cleaned.json> --out <dir> [--ids a,b] [--concurrency n] [--keyword-only]
```

Run the steps in the order below, or use `all` to run them in one go:

| Step | What it does |
|---|---|
| `query` | The answer model reads the question and writes search calls, using the plugin's own `memory_search` tool definition |
| `vectors` | Embeds every conversation segment and every query from the `query` step, and caches the vectors locally for search |
| `search` | Builds each question's index, runs all its calls in order, and records the search results passed to the model and each call's session ranking |
| `answer` | The answer model answers from the search results |
| `judge` | The judge model grades each answer |
| `score` | Prints retrieval scores, and answer accuracy once judge results exist |

- `--ids a,b`: run only the listed question ids (comma-separated).
- `--concurrency n`: number of questions processed at once in steps that call a model (default 16). `search` always runs one question at a time.
- `--keyword-only`: keyword search only. Use it with `search` or `all`; `all` then skips the `vectors` step. Keep runs with and without vectors in separate output directories. To use the same search calls in both, copy `query.jsonl` into the new directory first.

Each step appends results question by question, and rerunning a step skips the questions already done. If a question fails, the step ends with an error and a rerun retries the failed questions. With `all`, the later steps still run and the command exits with an error at the end.

## Cost

A full 500-question run costs about 8 CNY for `deepseek-flash` at off-peak rates, 3 USD for `gpt-6.3-astra` and 5 USD for `text-embedding-3-large`.

## Output files

All files are written to the `--out` directory. The JSONL files have one line per question:

- `query.jsonl`: the tool calls the model wrote and token usage.
- `vectors.jsonl`: vector count and token usage for each question.
- `vectors.sqlite`: the vector cache, so reruns are not billed again.
- `search.jsonl`: the results of each call as passed to the model, each call's session ranking, and whether only keywords were used.
- `answer.jsonl`: the model's answer and token usage.
- `judge.jsonl`: the judge model's reply and verdict.

Session ids in the data give away which sessions hold the evidence, so the script replaces every id with the first 24 hex characters of `sha256("anon:" + id)` before building the index. Output files use the replaced ids.

## Credits

The dataset and the answer and judge templates come from LongMemEval (MIT): <https://github.com/xiaowu0162/LongMemEval>.
