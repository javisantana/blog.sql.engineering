---
title: Testing agent traces with SQL
date: 2026-12-25
summary: MaxQ indexed nvidia/Open-SWE-Traces in a custom Rust DB on S3. I loaded part of the same dataset into sql.engineering and ran the queries with DuckDB.
tags: [sql, duckdb, iceberg, agents, s3]
issue: "02"
draft: false
---

Yesterday I saw [Max Loffgren's post about MaxQ](https://x.com/maxloffgren/status/2136220951704654022), a Rust database for agent traces built on S3. They indexed 1M+ traces from `nvidia/Open-SWE-Traces` and got 1 byte/token, 1ms warm keyword search, 3ms vector search and 250ms cold keyword search.

Pretty cool stuff, to be honest.

It made me wonder. What happens if you dont build a custom database at all? Just push the same agent traces as JSON into `sql.engineering`, let them land as Iceberg in your own S3, and run DuckDB on top.

So I tried it.

## Loading the dataset

The full `nvidia/Open-SWE-Traces` dataset is 59 GB of Parquet (~1M+ traces). I didn't load all of it. I didn't want to spend my morning pushing 60 GB or hit my own 64 MB/hour rate limit :)

Instead I streamed 316 full traces across three harnesses (`claudecode`, `openhands` and `sweagent`). One JSON event per agent step, posted to one URL. That's 28,832 steps, 58.4 MB of raw JSON, around 11.6M tokens.

Loading took 58 seconds, including pulling from Hugging Face. Zero retries.

In my S3 Tables bucket those 58.4 MB of JSON landed as 15.0 MB of Parquet. **That's 1.29 bytes/token with plain Parquet and zero custom storage engine.** Not 1 byte/token, sure, but pretty close. And the AWS bill for the 156 write ops was less than a tenth of a cent.

## Running the queries

First I attached the S3 Iceberg table directly in DuckDB and ran cold queries straight against S3:

```sql title="cold_stats.sql"
SELECT
  json_extract_string(body::JSON, '$.harness') AS harness,
  json_extract_string(body::JSON, '$.model')   AS model,
  count(DISTINCT json_extract_string(body::JSON, '$.trajectory_id')) AS traces,
  count(*) AS steps,
  round(100.0 * count(DISTINCT CASE
    WHEN json_extract(body::JSON, '$.resolved')::INT = 1
    THEN json_extract_string(body::JSON, '$.trajectory_id') END)
    / count(DISTINCT json_extract_string(body::JSON, '$.trajectory_id')), 1) AS resolve_pct
FROM lake.analytics.events
GROUP BY 1, 2 ORDER BY traces DESC;
```

```text title="duckdb (cold on S3 — 2.3s)"
┌────────────┬────────────────────┬────────┬───────┬─────────────┐
│  harness   │       model        │ traces │ steps │ resolve_pct │
├────────────┼────────────────────┼────────┼───────┼─────────────┤
│ openhands  │ Qwen3.8-Flash-Next │    146 │  8621 │        58.9 │
│ claudecode │ Qwen3.8-27B        │     89 │  7892 │        67.4 │
│ sweagent   │ MiniMax-M2.5       │     81 │ 12319 │        35.8 │
└────────────┴────────────────────┴────────┴───────┴─────────────┘
```

A cold keyword search for `ImportError` across all 28,832 steps took **2.0 seconds** (184 matching steps in 90 traces).

Obviously slower than 250ms. Plain Iceberg has no inverted index, so DuckDB has to pull the Parquet files from S3 and scan them. That's the trade-off.

Then I extracted the table once into a local DuckDB file (`3.3s`) and built DuckDB's built-in BM25 `fts` index (`3.1s`). Once warm, everything flies:

| Query (28,832 steps / 11.6M tokens) | Cold (S3) | Warm (local DuckDB) |
| --- | ---: | ---: |
| Pass rate by harness & model | 2,295 ms | 5 ms |
| Keyword search (`ImportError`) | 1,999 ms | 9 ms |
| BM25 full-text search (`pytest timeout`) | — | 12 ms |
| Tool loop detector (`LAG()` window) | — | 5 ms |
| Replay one trajectory step-by-step | — | 1 ms |
| Top tools across harnesses | — | 1 ms |

## One query that actualy surprised me

With all the steps in SQL, I wanted to see if agents getting stuck calling the same tool over and over kills pass rate. One `LAG()` window query, 5ms:

```sql title="loop_detector.sql"
WITH tool_steps AS (
  SELECT trajectory_id, resolved, step_idx,
         array_to_string(tools, ',') AS tool_sig
  FROM steps WHERE len(tools) > 0
),
runs AS (
  SELECT *,
    CASE WHEN tool_sig = lag(tool_sig) OVER (PARTITION BY trajectory_id ORDER BY step_idx)
         THEN 0 ELSE 1 END AS is_new
  FROM tool_steps
),
streaks AS (
  SELECT trajectory_id, resolved, count(*) AS streak
  FROM (SELECT *, sum(is_new) OVER (PARTITION BY trajectory_id ORDER BY step_idx) AS grp FROM runs)
  GROUP BY 1, 2, grp
),
per_trace AS (
  SELECT trajectory_id, resolved, max(streak) AS max_streak FROM streaks GROUP BY 1, 2
)
SELECT
  CASE WHEN max_streak >= 5 THEN 'looped (>=5x same tool)' ELSE 'clean (<5x)' END AS behavior,
  count(*) AS traces,
  round(100.0 * avg(resolved), 1) AS resolve_pct,
  max(max_streak) AS worst_streak
FROM per_trace GROUP BY 1 ORDER BY 1;
```

```text title="duckdb (warm — 5ms)"
┌─────────────────────────┬────────┬─────────────┬──────────────┐
│        behavior         │ traces │ resolve_pct │ worst_streak │
├─────────────────────────┼────────┼─────────────┼──────────────┤
│ clean (<5x)             │     64 │        82.8 │            4 │
│ looped (>=5x same tool) │    252 │        40.5 │           77 │
└─────────────────────────┴────────┴─────────────┴──────────────┘
```

82.8% pass rate when the agent stays clean, 40.5% when it loops. One run called the exact same tool 77 times in a row.

And replaying any trace step-by-step is 1ms:

```text title="replay trace (1ms)"
step 0 | system    |           | You are a Claude agent...
step 2 | assistant | Bash,Bash |
step 5 | assistant | Read      |
step 7 | assistant | Bash      | Now let me look at the tests and other usages...
```

## So do you need a custom database?

Don't get me wrong, MaxQ looks super solid. If you are running huge RL training loops over millions of traces and you need vector search or trajectory forking, a custom Rust engine makes total sense. Different problem than what I'm doing here.

For the other 90% of teams just trying to figure out why their agent broke in production, dumping JSON events into S3 Iceberg and running DuckDB gets you 80% of what you need without maintaining a new database.

Turns out boring SQL is still hard to beat :)
