# Review analysis

Use the dataset the user specifies. Otherwise, start with `./reviews.sqlite` from the repository root. The database is local and Git-ignored. If it is unavailable, check for a matching `reviews-<appid>.ndjson` export and report which source you used. SQLite and its exports can contain the same reviews. When combining datasets, deduplicate by `(appid, recommendationid)`.

## Query the data

Keep analysis read-only unless the user requests a fetch, import, refresh, or app-name backfill. Use the native SQLite CLI with `-readonly -json` for machine-readable SQL queries. The project's `stats` and `export` commands also open existing databases read-only by default.

```sh
bun run --silent start stats --format json
bun run --silent start stats --appid 361420 --format json
sqlite3 -readonly -json ./reviews.sqlite "SELECT COUNT(*) AS reviews FROM reviews"
```

Replace the example App ID with the game under analysis. Use SQL aggregates and explicit `LIMIT` clauses for review text to keep results manageable. See [docs/review-analysis.md](docs/review-analysis.md) for ready-to-run examples covering collection coverage, FTS5 topic counts, sampling, monthly trends, and playtime groups.

To find stored games, their review counts, and their review date ranges, run this from the repository root:

```sh
sqlite3 -readonly -json ./reviews.sqlite <<'SQL'
SELECT r.appid, a.name, COUNT(*) AS reviews,
       date(MIN(r.timestamp_created), 'unixepoch') AS first_review_utc,
       date(MAX(r.timestamp_created), 'unixepoch') AS last_review_utc
FROM reviews AS r
LEFT JOIN apps AS a ON a.appid = r.appid
GROUP BY r.appid, a.name
ORDER BY reviews DESC;
SQL
```

- Scope game-specific queries by `appid`. Use `reviews.voted_up` for Steam's recommendation (`1` positive, `0` negative). Use `timestamp_created` for when a review was written and `timestamp_updated` for when it was last edited. Both are Unix seconds.
- Use `reviews_fts` to find candidate reviews by topic. Join it to `reviews` on `rowid`, and use a column filter such as `reviews_fts MATCH 'review : (crash* OR "stops responding")'` to search player comments. The index also contains `developer_response`. If `sqlite3` reports `no such module: fts5`, check the executable with `command -v sqlite3`. Fedora's `/usr/bin/sqlite3` supports FTS5 and can be invoked directly if the current shell still resolves the Android SDK binary.
- Check `scrape_state` for the status and filters of relevant fetches, including language, recommendation, and purchase type. A completed fetch applies to its recorded query. Imported reviews may have no scrape state.

## Report findings

- State the dataset, App ID, review count, date range, and filters used. Give the denominator for percentages and describe any known gaps in coverage.
- Read the matched reviews in context before assigning themes. Describe how you sampled reviews and limit prevalence claims to the set you measured. Cite review IDs when quoting individual reviews.
- Distinguish keyword match rates from themes verified by reading reviews. Preserve sampled review IDs and describe any stratification by recommendation, language, or time period.

See [README.md](README.md) for fetch and export options and [src/db.ts](src/db.ts) for the database schema.
Consult [docs/review-fields.md](docs/review-fields.md) for field meanings, units, missing values, and collection metadata.
