---
title: How to analyze live Wikipedia changes with SQL
date: 2026-12-26
summary: Stream Wikimedia's live recentchange firehose into S3 Iceberg with 25 lines of Python and query bot ratio, edit wars, and byte deltas in DuckDB.
tags: [wikipedia, streaming, sql, duckdb, iceberg]
issue: "05"
draft: false
---

Wikimedia publishes every single edit across Wikipedia, Wikidata and Wiktionary as a free public Server-Sent Events stream at `https://stream.wikimedia.org/v2/stream/recentchange`. No API key, no signup, roughly 50 to 100 real events every second.

Whenever people demo "real-time streaming to Iceberg" with this feed, they spin up Docker Compose with Kafka, ZooKeeper, Flink, a Schema Registry and MinIO. Half an hour later your laptop fan sounds like an F16 and you still haven't run a single query.

You can land the exact same stream into Apache Iceberg in your S3 bucket with 25 lines of Python and zero brokers.

## 1. Pipe the SSE firehose into `sql.engineering`

Each Wikimedia event is a JSON object with `wiki`, `type`, `title`, `user`, `bot`, `minor`, `server_name`, and `length: { old, new }`. Batch 100 lines at a time and POST them to your source URL:

```python title="wiki_to_iceberg.py"
import json, os, urllib.request

WIKI_URL = "https://stream.wikimedia.org/v2/stream/recentchange"
INGEST_URL = f"https://sql.engineering/e/{os.environ['WRITE_KEY']}"
KEEP = ("wiki", "type", "namespace", "title", "user", "bot", "minor", "length", "server_name", "timestamp")

req = urllib.request.Request(WIKI_URL, headers={"User-Agent": "wiki-sql-demo/1.0 (hello@sql.engineering)"})
batch = []

with urllib.request.urlopen(req) as resp:
    for raw in resp:
        if not raw.startswith(b"data: "):
            continue
        ev = json.loads(raw[6:])
        batch.append({k: ev.get(k) for k in KEEP})
        if len(batch) >= 100:
            post = urllib.request.Request(
                INGEST_URL,
                data=json.dumps(batch).encode(),
                headers={"Content-Type": "application/json"},
            )
            urllib.request.urlopen(post).read()
            batch.clear()
```

Run it for ten minutes. That's roughly 30,000 live Wikimedia events, around 12 MB of raw JSON, landing as ~2.5 MB of compressed Parquet in your S3 Tables bucket. AWS bill for the whole test: less than a penny.

## 2. Bots vs humans across wikis

Attach your S3 Iceberg table in DuckDB and check who is actualy doing the editing right now:

```sql title="bots_by_wiki.sql"
SELECT
  json_extract_string(body::JSON, '$.wiki') AS wiki,
  count(*) AS edits,
  round(100.0 * avg(CASE WHEN json_extract(body::JSON, '$.bot')::BOOLEAN THEN 1 ELSE 0 END), 1) AS bot_pct,
  sum(
    coalesce(json_extract(body::JSON, '$.length.new')::INT, 0) -
    coalesce(json_extract(body::JSON, '$.length.old')::INT, 0)
  ) AS net_bytes
FROM lake.analytics.events
WHERE json_extract_string(body::JSON, '$.type') = 'edit'
GROUP BY 1
ORDER BY edits DESC
LIMIT 12;
```

You immediately see the difference between projects: `wikidatawiki` is usually 60-80% bots maintaining structured items, while `enwiki` and `eswiki` are mostly humans fixing typos and arguing over citations.

## 3. Finding live edit wars in one query

Here is a fun one. **An edit war leaves a very specific signature: lots of total byte churn, multiple editors, and almost zero net byte change because people keep reverting each other.**

```sql title="edit_wars.sql"
WITH edits AS (
  SELECT
    json_extract_string(body::JSON, '$.wiki') AS wiki,
    json_extract_string(body::JSON, '$.title') AS title,
    json_extract_string(body::JSON, '$.user') AS editor,
    coalesce(json_extract(body::JSON, '$.length.new')::INT, 0) -
    coalesce(json_extract(body::JSON, '$.length.old')::INT, 0) AS delta
  FROM lake.analytics.events
  WHERE json_extract_string(body::JSON, '$.type') = 'edit'
    AND json_extract(body::JSON, '$.namespace')::INT = 0
    AND NOT coalesce(json_extract(body::JSON, '$.bot')::BOOLEAN, false)
)
SELECT
  wiki,
  title,
  count(*) AS edits,
  count(DISTINCT editor) AS editors,
  sum(abs(delta)) AS total_churn_bytes,
  sum(delta) AS net_bytes
FROM edits
GROUP BY 1, 2
HAVING count(*) >= 4 AND count(DISTINCT editor) >= 2
ORDER BY total_churn_bytes DESC
LIMIT 15;
```

You can also spot breaking news in real time by grouping `enwiki` article edits into 5-minute buckets (`time_bucket(INTERVAL '5 minutes', ts)`) and sorting by unique editors per page. Whenever something happens in the world, the corresponding Wikipedia page spikes within two minutes.

Zero Kafka, zero Flink, 25 lines of standard-library Python and a DuckDB prompt :)
