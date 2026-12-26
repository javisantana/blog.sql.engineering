---
title: Why I built sql.engineering
date: 2026-12-25
summary: Your web events in your own S3 so you or your agent can run SQL on them.
tags: [sql, iceberg, s3, duckdb, agents]
issue: "01"
draft: false
---

Every time I launch a site I hit the same wall. I want to know what users are doing. Pageviews, clicks, signups, basic stuff.

You have two options and both kind of suck.

You use a SaaS anayltics tool. Easy to start, then your data is trapped in their UI. You can't run real SQL unless you pay some crazy enterprise plan. Half the time their dashbaord doesn't even show what you want.

Or you build it yourself. Two days later you are fighting queues, retries, schemas and tiny files in S3. All of that just to count clicks.

I got tired of losing my time on this.

The thing is, you don't really need a dashboard anymore. You already have Claude Code or Cursor. Agents are super good at writing SQL. They just need your raw events in a place they can query fast.

**If your events land in your own S3 bucket as Iceberg tables, the problem is solved.**

That's what sql.engineering actualy does. Drop a script tag on your site, or POST JSON to one URL. We write the events straight into Apache Iceberg tables in your own AWS S3. No dashboard, no lock-in, no pipeline to babysit.

You don't even fill a signup form. Paste `/llms.txt` into your coding agent, it sets up the account and wires S3 in two minutes. Then you just query your files with DuckDB:

```sql title="duckdb"
SELECT event_name, count(*) AS total
FROM iceberg_scan('s3://your-bucket/warehouse/events')
WHERE ts >= now() - INTERVAL '7 days'
GROUP BY 1 ORDER BY 2 DESC;
```

Two months free, then $1/month. I made the math, cheaper than debugging a broken Lambda.

Just your events in S3 and a terminal with DuckDB :)
