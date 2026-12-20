# Querying and analyzing reviews

Run the examples from the repository root. Replace App ID `361420`, language, terms, and dates with the ones needed for the requested analysis. Select another database with `--db <path>` or use its path in the SQLite CLI. See the [field reference](review-fields.md) for units and meanings.

## Identify the dataset and its coverage

```sh
bun run --silent start stats --format json
bun run --silent start stats --appid 361420 --format json
```

The first command lists stored apps and their latest fetch records. The second reports the selected app's review count, dates, languages, and saved fetch queries. Look for missing fetch records, filtered or incomplete crawls, pending refreshes, and discrepancies between `stored_matching` and `total_matching`. Treat the saved estimate as a reference from the recorded fetch date. Use the actual stored rows as the denominator for analysis.

Inspect the live database schema if necessary.

```sh
sqlite3 -readonly -json ./reviews.sqlite "SELECT name, type FROM sqlite_schema WHERE type IN ('table', 'view') ORDER BY name"
sqlite3 -readonly -json ./reviews.sqlite "PRAGMA table_info(reviews)"
```

## Retrieve structured results

Use `sqlite3 -readonly -json` for machine-readable SQL queries, including multiline SQL via stdin. Prefer small aggregates and bounded samples of review text. Specify SQL `LIMIT` clauses and count the matching population separately when retrieving samples. On Fedora's CLI, a query returning zero rows produces empty stdout with a successful exit status.

Check which executable the shell resolves with `command -v sqlite3`. Fedora's `sqlite` package includes FTS5. If the current shell still resolves the Android SDK binary, invoke `/usr/bin/sqlite3` directly.

```sh
sqlite3 -readonly -json ./reviews.sqlite "SELECT sqlite_compileoption_used('ENABLE_FTS5') AS fts5;"
```

An FTS5-enabled build returns `1`.

```sh
sqlite3 -readonly -json ./reviews.sqlite <<'SQL'
SELECT appid, language, COUNT(*) AS reviews
FROM reviews
WHERE appid = 361420
GROUP BY appid, language
ORDER BY reviews DESC;
SQL
```

## Find and measure candidate topics

Search player text using `review :` to restrict FTS5 to that column. A single keyword may miss word variants. Combine prefixes, synonyms, and quoted phrases. For example, `crash*` matches words beginning with "crash", while `"stops responding"` searches for that phrase. Consult [SQLite's FTS5 syntax](https://www.sqlite.org/fts5.html#full_text_query_syntax) for additional operators.

```sh
sqlite3 -readonly -json ./reviews.sqlite <<'SQL'
SELECT
  r.recommendationid,
  r.language,
  r.voted_up,
  snippet(reviews_fts, 0, '[', ']', '…', 24) AS excerpt
FROM reviews_fts
JOIN reviews AS r ON r.rowid = reviews_fts.rowid
WHERE reviews_fts MATCH 'review : (crash* OR "stops responding")'
  AND r.appid = 361420
  AND r.language = 'english'
  AND r.voted_up = 0
ORDER BY bm25(reviews_fts)
LIMIT 10;
SQL
```

Read the complete reviews before assigning themes. Ranked search is useful for discovery, and random sampling is useful for checking recurring issues. Repeat the same filters when measuring how many reviews matched.

```sh
sqlite3 -readonly -json ./reviews.sqlite <<'SQL'
WITH eligible AS (
  SELECT rowid
  FROM reviews
  WHERE appid = 361420 AND language = 'english' AND voted_up = 0
), matches AS (
  SELECT f.rowid
  FROM reviews_fts AS f
  JOIN eligible AS r ON r.rowid = f.rowid
  WHERE reviews_fts MATCH 'review : (crash* OR "stops responding")'
)
SELECT
  (SELECT COUNT(*) FROM eligible) AS eligible_reviews,
  (SELECT COUNT(*) FROM matches) AS matching_reviews,
  ROUND(100.0 * (SELECT COUNT(*) FROM matches)
        / NULLIF((SELECT COUNT(*) FROM eligible), 0), 2) AS match_percentage;
SQL
```

Report this percentage as a keyword match rate. Themes can be expressed using synonyms, negation, other languages, and unrelated uses of a keyword. Assess matches in context before reporting a theme's prevalence.

## Sample reviews

For a random sample within a topic, retrieve complete review bodies and keep their IDs.

```sh
sqlite3 -readonly -json ./reviews.sqlite <<'SQL'
SELECT r.recommendationid, r.timestamp_created, r.voted_up, r.review
FROM reviews_fts
JOIN reviews AS r ON r.rowid = reviews_fts.rowid
WHERE reviews_fts MATCH 'review : (crash* OR "stops responding")'
  AND r.appid = 361420
  AND r.language = 'english'
  AND r.voted_up = 0
ORDER BY random()
LIMIT 10;
SQL
```

To compare positive and negative reviews, a stratified sample provides up to ten nonempty reviews per recommendation group.

```sh
sqlite3 -readonly -json ./reviews.sqlite <<'SQL'
WITH sample AS (
  SELECT recommendationid, voted_up, review,
         ROW_NUMBER() OVER (PARTITION BY voted_up ORDER BY random()) AS sample_rank
  FROM reviews
  WHERE appid = 361420 AND language = 'english'
    AND voted_up IN (0, 1) AND length(trim(review)) > 0
)
SELECT recommendationid, voted_up, review
FROM sample
WHERE sample_rank <= 10
ORDER BY voted_up, sample_rank;
SQL
```

Record the filters, sample size, sampled review IDs, and sampling method. Random draws change between runs, so retain the IDs for reproducibility. A balanced sample supports comparisons between strata. For overall prevalence, use population counts and account for each stratum's size. Apply the same approach across languages or time periods when needed.

## Analyze changes over time and playtime

Group recommendation counts by creation month, in UTC, using known recommendation values. Interpret the final month in light of its partial collection window and the saved fetch date.

```sh
sqlite3 -readonly -json ./reviews.sqlite <<'SQL'
SELECT
  strftime('%Y-%m', timestamp_created, 'unixepoch') AS review_month,
  COUNT(*) AS reviews,
  SUM(voted_up = 1) AS positive_reviews,
  ROUND(AVG(voted_up) * 100, 1) AS positive_percentage
FROM reviews
WHERE appid = 361420 AND voted_up IN (0, 1)
  AND timestamp_created >= unixepoch('2026-01-01')
GROUP BY review_month
ORDER BY review_month;
SQL
```

Use playtime at review for playtime comparisons. Playtime is stored in minutes. This example keeps unavailable values in an explicit group and reports the size of each cohort.

```sh
sqlite3 -readonly -json ./reviews.sqlite <<'SQL'
WITH cohorts AS (
  SELECT voted_up,
    CASE
      WHEN author_playtime_at_review IS NULL THEN 'Unknown'
      WHEN author_playtime_at_review < 60 THEN 'Under 1 hour'
      WHEN author_playtime_at_review < 300 THEN '1–5 hours'
      WHEN author_playtime_at_review < 1200 THEN '5–20 hours'
      ELSE '20+ hours'
    END AS playtime_group
  FROM reviews
  WHERE appid = 361420 AND language = 'english' AND voted_up IN (0, 1)
)
SELECT playtime_group, COUNT(*) AS reviews,
       ROUND(AVG(voted_up) * 100, 1) AS positive_percentage
FROM cohorts
GROUP BY playtime_group
ORDER BY reviews DESC;
SQL
```

Interpret recommendation differences as associations within the stored reviews. Review creation dates and playtime-at-review describe the review's original context, while the current stored recommendation and text may reflect later edits.
