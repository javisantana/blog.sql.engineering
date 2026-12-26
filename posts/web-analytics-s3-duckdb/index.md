---
title: How to do web analytics in S3 with DuckDB
date: 2026-12-26
summary: Drop one script tag on your site, land pageviews and scroll events as Iceberg in your own S3, and answer traffic questions with plain SQL.
tags: [web-analytics, sql, duckdb, iceberg, s3]
issue: "03"
draft: false
---

Every time I ship a new site I only care about five numbers. How many people showed up, where they came from, which pages they opened, if they actualy read past the fold, and if they clicked the button.

That's it. You don't need a 40-tab SaaS dashbaord for five SQL queries.

Here is the exact setup we run on `sql.engineering` itself.

## 1. Drop one script tag

Put `tracking.js` on your pages with your source's write key (your coding agent creates the source in 2 minutes from `/llms.txt`):

```html title="index.html"
<script defer src="https://sql.engineering/tracking.js" data-key="wk_your_write_key"></script>
```

Out of the box it batches `start` (pageview), `end` (active reading time and max scroll %), `scroll`, `click`, `copy`, and `reached_end` events and posts them straight into your S3 Iceberg table.

If you want to know which section on a landing page loses people, add `data-analytics-section` to your `<section>` tags:

```html title="sections.html"
<section id="hero" data-analytics-section="hero">...</section>
<section id="pricing" data-analytics-section="pricing">...</section>
```

That emits `section_enter` and `section_exit` events automatically. Zero extra JS.

## 2. Attach your S3 Table in DuckDB

Every event lands as compressed Parquet inside your own AWS S3 Tables bucket (or a hosted table if you don't want to touch IAM yet). Open DuckDB and attach it read-only:

```sql title="attach.sql"
INSTALL iceberg; LOAD iceberg;
CREATE SECRET (TYPE s3, PROVIDER credential_chain, CHAIN 'env', REGION 'eu-north-1');
ATTACH 'arn:aws:s3tables:eu-north-1:123456789012:bucket/my-web-events' AS web (
  TYPE iceberg, ENDPOINT_TYPE s3_tables, READ_ONLY
);
```

## 3. Daily visitors, top pages and referrers

This is 90% of what people open Google Analytics or Plausible for:

```sql title="traffic.sql"
SELECT
  date_trunc('day', ts) AS day,
  json_extract_string(body::JSON, '$.path') AS path,
  count(DISTINCT json_extract_string(body::JSON, '$.sessionId')) AS sessions,
  count(*) FILTER (WHERE json_extract_string(body::JSON, '$.type') = 'start') AS pageviews
FROM web.analytics.events
WHERE ts >= now() - INTERVAL 14 DAY
GROUP BY 1, 2
ORDER BY 1 DESC, 3 DESC
LIMIT 20;
```

Want to see where traffic actualy comes from (including ChatGPT, Perplexity, HN, X and so on)? Group by referrer domain:

```sql title="referrers.sql"
SELECT
  coalesce(nullif(regexp_extract(json_extract_string(body::JSON, '$.referrer'), '^https?://([^/]+)', 1), ''), '(direct)') AS source,
  count(DISTINCT json_extract_string(body::JSON, '$.sessionId')) AS sessions
FROM web.analytics.events
WHERE ts >= now() - INTERVAL 7 DAY
  AND json_extract_string(body::JSON, '$.type') = 'start'
GROUP BY 1
ORDER BY 2 DESC
LIMIT 15;
```

## 4. Did anyone actualy read the page?

Pageviews lie all the time. Half your HN traffic bounces in 3 seconds. Because `tracking.js` measures visible active time (ignoring background tabs) and max scroll depth on `end`, you can check real engagement in one query:

```sql title="engagement.sql"
SELECT
  json_extract_string(body::JSON, '$.path') AS path,
  count(DISTINCT json_extract_string(body::JSON, '$.sessionId')) AS sessions,
  round(quantile_cont(TRY_CAST(json_extract(body::JSON, '$.activeDuration') AS DOUBLE), 0.5)
        FILTER (WHERE json_extract_string(body::JSON, '$.type') = 'end'), 1) AS median_active_s,
  round(quantile_cont(TRY_CAST(json_extract(body::JSON, '$.maxProgress') AS DOUBLE), 0.5)
        FILTER (WHERE json_extract_string(body::JSON, '$.type') = 'end'), 0) AS median_scroll_pct,
  count(DISTINCT CASE WHEN json_extract_string(body::JSON, '$.type') = 'reached_end'
        THEN json_extract_string(body::JSON, '$.sessionId') END) AS finished
FROM web.analytics.events
WHERE ts >= now() - INTERVAL 7 DAY
GROUP BY 1
ORDER BY 2 DESC;
```

And if you tagged your landing page sections, the drop-off funnel is literally six lines:

```sql title="section_dropoff.sql"
SELECT
  json_extract_string(body::JSON, '$.sectionName') AS section,
  count(DISTINCT json_extract_string(body::JSON, '$.sessionId')) AS sessions
FROM web.analytics.events
WHERE ts >= now() - INTERVAL 7 DAY
  AND json_extract_string(body::JSON, '$.type') = 'section_enter'
GROUP BY 1
ORDER BY 2 DESC;
```

**Once the raw events are in S3 Iceberg, you don't even have to write these queries by hand.** Point Claude Code or Cursor at your table and ask "which referrer had the highest scroll depth this week?" and it runs DuckDB for you.

No dashboards, no cookie-banner bloat, and you keep every row forever :)
