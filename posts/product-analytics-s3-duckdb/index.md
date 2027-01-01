---
title: How to do product analytics in S3 with DuckDB
date: 2026-12-26
summary: Track signups, feature usage, and funnels straight into Apache Iceberg in your S3 bucket and run retention and funnel SQL in DuckDB.
tags: [product-analytics, sql, duckdb, iceberg, funnels]
issue: "04"
draft: false
---

Product analytics tools all have the same business model. Free while you have ten users, then $300/month the week your app gets traction, and enterprise pricing if you want your own raw events back in S3.

And being honest, 90% of product analytics is just three things: did users finish onboarding, which features do they actualy use, and do they come back next week.

All three are boring SQL.

## 1. Track browser + backend events to the same table

In the browser, `tracking.js` exposes `window.analytics.track(name, props)`. Call it wherever something meaningful happens:

```javascript title="app.js"
window.analytics.track("checkout_started", { plan: "pro", billing: "monthly" });
```

For things you don't trust the browser with (billing webhooks, API calls, background jobs, signups), just POST JSON straight from your backend. No SDK, no `npm install`:

```bash title="backend_event.sh"
curl --http2 -sS -X POST https://sql.engineering/e/<WRITE_KEY> \
  -H 'Content-Type: application/json' \
  -d '{
    "type": "source_created",
    "user_id": "usr_9182",
    "plan": "starter",
    "region": "eu-north-1"
  }'
```

Notice there is no schema migration step. You add a new property to the JSON object on Tuesday and query it in DuckDB five minutes later.

## 2. Conversion funnels in plain SQL

Forget clicking through a slow funnel builder UI. In DuckDB you compute a multi-step user funnel in one scan:

```sql title="funnel.sql"
WITH user_steps AS (
  SELECT
    json_extract_string(body::JSON, '$.user_id') AS user_id,
    bool_or(json_extract_string(body::JSON, '$.type') = 'signup_completed') AS s1_signup,
    bool_or(json_extract_string(body::JSON, '$.type') = 'source_created')   AS s2_source,
    bool_or(json_extract_string(body::JSON, '$.type') = 'first_query_run')  AS s3_query,
    bool_or(json_extract_string(body::JSON, '$.type') = 'plan_upgraded')    AS s4_paid
  FROM lake.analytics.events
  WHERE ts >= now() - INTERVAL 30 DAY
    AND json_extract_string(body::JSON, '$.user_id') IS NOT NULL
  GROUP BY 1
)
SELECT
  count(*) FILTER (WHERE s1_signup) AS signed_up,
  count(*) FILTER (WHERE s1_signup AND s2_source) AS created_source,
  count(*) FILTER (WHERE s1_signup AND s2_source AND s3_query) AS ran_query,
  count(*) FILTER (WHERE s1_signup AND s2_source AND s3_query AND s4_paid) AS paid,
  round(100.0 * count(*) FILTER (WHERE s1_signup AND s4_paid) / nullif(count(*) FILTER (WHERE s1_signup), 0), 1) AS signup_to_paid_pct
FROM user_steps;
```

Want to slice that funnel by signup plan, country, or feature flag? Add one column to `GROUP BY`. Try doing that cleanly when your SaaS UI caps breakdown properties on the starter tier.

## 3. Weekly cohort retention

This is the chart every founder puts in investor updates (and usually spends half a day fighting a BI tool to build):

```sql title="retention.sql"
WITH activity AS (
  SELECT DISTINCT
    json_extract_string(body::JSON, '$.user_id') AS user_id,
    date_trunc('week', ts)::DATE AS active_week
  FROM lake.analytics.events
  WHERE ts >= now() - INTERVAL 84 DAY
    AND json_extract_string(body::JSON, '$.user_id') IS NOT NULL
),
cohorts AS (
  SELECT user_id, min(active_week) AS cohort_week
  FROM activity
  GROUP BY 1
)
SELECT
  c.cohort_week,
  date_diff('week', c.cohort_week, a.active_week) AS week_n,
  count(DISTINCT a.user_id) AS active_users,
  round(100.0 * count(DISTINCT a.user_id) / first_value(count(DISTINCT a.user_id))
        OVER (PARTITION BY c.cohort_week ORDER BY date_diff('week', c.cohort_week, a.active_week)), 1) AS retained_pct
FROM cohorts c
JOIN activity a USING (user_id)
GROUP BY 1, 2
ORDER BY 1 DESC, 2 ASC;
```

## 4. The actual superpower: joining with your real database

**The moment product analytics lives in S3 Iceberg, you can join clickstream events straight against your Postgres users table or a Stripe CSV in the same DuckDB query.**

```sql title="revenue_by_feature.sql"
ATTACH 'dbname=prod host=localhost' AS pg (TYPE postgres, READ_ONLY);

SELECT
  json_extract_string(e.body::JSON, '$.type') AS feature,
  count(DISTINCT u.id) AS users,
  sum(u.mrr_cents) / 100.0 AS total_mrr_usd
FROM lake.analytics.events e
JOIN pg.public.users u
  ON u.id = json_extract_string(e.body::JSON, '$.user_id')
WHERE e.ts >= now() - INTERVAL 30 DAY
GROUP BY 1
ORDER BY total_mrr_usd DESC;
```

No reverse-ETL, no Fivetran bill, no syncing customer PII into a third-party SaaS just to check which feature drives paid renewals.

Just events in S3 and SQL on your laptop :)
