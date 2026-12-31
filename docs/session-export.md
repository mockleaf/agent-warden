# Working with session exports

Run `agent-warden export --format json > sessions.json` with the CLI installed, or use `node dist-server/cli/warden.js` from a local build. Use `--format csv` for a spreadsheet. CSV prefixes formula-like text with an apostrophe. JSON preserves the original values.

Each row covers a whole session from `startedAt` to `updatedAt`. The `provider` identifies the agent. The `model` label can represent only one model, even if you switched during a session. Project numbers are local to each export. Avoid joining separate exports by those numbers or summing overlapping exports.

`estimatedCostUsd` includes the cache discount. `cacheSavedUsd` shows how much more the same usage would have cost without it. This [jq](https://jqlang.org/) command totals estimates by agent.

```sh
jq 'group_by(.provider) | map({provider: .[0].provider,
  sessions: length, tokens: map(.totalTokens) | add,
  estimatedUsd: map(.estimatedCostUsd) | add})' sessions.json
```

Check `usageTruncated` and any warnings on stderr before interpreting totals. The scanner can skip oversized files or return partial counts.

## Compare rates for a Codex workload

For an optional offline comparison, use a sample of single-model Codex sessions where you know the model. Codex `inputTokens` already includes `cachedInputTokens`. Split the two buckets for tools that price them separately. Keep the output count as recorded and leave out the dollar estimates, which are based on local pricing rules.

```sh
jq -e --arg model gpt-5.4-mini '
  map(select(.provider == "codex" and .model == $model
    and (.usageTruncated | not) and .totalTokens > 0))
  | if length == 0 then error("No matching Codex sessions") else
    {models: [{model: $model, input: map(.inputTokens - .cachedInputTokens) | add,
      cache_read: map(.cachedInputTokens) | add, output: map(.outputTokens) | add}]}
    end' sessions.json > usage.json
```

For example, [reduce-ai-costs](https://github.com/cheaper-inference/reduce-ai-costs) can compare reference API rates with Cheaper Inference's rates. With the CLI installed and a local catalog snapshot, run `reduce-ai-costs --usage usage.json --catalog prices.json` in a directory containing only those two files. The tool also scans the working directory. It treats the selected volume as one month of API usage, regardless of the session dates. This comparison cannot predict subscription charges.
