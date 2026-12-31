# Steam Reviews Downloader

Download Steam reviews into SQLite, resume interrupted downloads, and export reviews to NDJSON or JSON.

## Quick start

With Bun installed, run these commands from the repository root. Replace `3263320` with your Steam App ID. [Install Bun](https://bun.com/docs/installation)

```bash
bun install
bun run start fetch 3263320 --limit 100 --export
bun run start stats --appid 3263320
bun run start export 3263320 --output sample.json
```

The default database is `./reviews.sqlite`. Use `--db <path>` on any command to select another database. `fetch` and `import` can create it. `stats` and `export` open existing databases read-only unless you explicitly request an app-name backfill with `stats`. `fetch` starts with the newest reviews, includes all languages, and runs without a review limit by default.

Both `fetch` and `export` also accept `--appid 3263320` or `-a 3263320`.

Add `--export` to `fetch` to write `./reviews-<appid>.ndjson` after a successful run, including when the fetch is already marked complete. The export includes all stored reviews for that App ID in the selected database. If the file already exists, use `export <appid> --overwrite` to replace it.

The fetch banner shows the app, query filters, saved review count, and export destination when requested. It displays a saved Steam estimate when available and reports the first estimate from the current run if it differs.

Full and resumed fetches show the share of Steam's estimated total already stored for the selected language, recommendation, and purchase filters. A limited run measures progress against its limit. An unlimited `--fresh` run counts reviews scanned since the restart. The ETA appears after five pages when progress is steady and a target is available. Refreshes show elapsed time because they can stop when they reach stored reviews.

## See which apps are stored

`stats` shows a database-wide summary and one row per app, sorted by stored review count. Each row includes the positive review percentage, number of languages, latest review date, and saved fetch date and status. Apps with no saved fetch query show `No record`; interrupted refreshes show `Refresh pending`. The fetch date and status describe the most recently updated query for that app, including any filters it used.

```bash
bun run start stats
bun run start stats --appid 3263320
```

With `--appid`, stats shows the full app name, positive and negative review counts, review date range, language distribution, and all saved fetch queries. Each query shows its filters, status, update date, fetched pages, Steam's saved estimate, and the current stored review count matching its language, recommendation, and purchase filters.

Use `--format json` for machine-readable statistics.

```bash
bun run start stats --format json
bun run start stats --appid 3263320 --format json
```

The overview JSON contains total reviews, the number of apps with fetch records, and an `apps` array with a `latest_fetch` object (or `null`) for each app. With an App ID, the result contains an `app` object with language counts and all `fetch_queries`, including `stored_matching` for each query. A missing app returns `"app": null`. Counts are numbers, percentages range from 0 to 100 (or `null` for zero reviews), and timestamps are Unix seconds.

`fetch` looks up and caches the Steam Store name when it saves reviews for an app without a name. Name lookups retry transient request failures up to twice, with a ten-second timeout per attempt and a thirty-second overall timeout. If a lookup fails, the command warns and apps with unavailable names are shown by App ID.

Run this command to fill in names for reviews already in the database, including imports.

```bash
bun run start stats --backfill-app-names
```

Add `--appid 3263320` to look up just that app. Backfill skips cached names and requires an internet connection.

## Resume or refresh a download

Run `fetch` again with the same App ID, database, and filters to resume from the last saved page. After a fetch completes, use `--refresh` to check for new reviews or add `--filter updated` to include edited reviews.

```bash
bun run start fetch 3263320 --refresh
bun run start fetch 3263320 --filter updated --refresh
```

Use `--fresh` to restart from page one while keeping stored reviews.

## Upgrading an existing database

New databases store each review in structured columns. For a database with `reviews.raw_json`, read-only stats and exports still work. Before fetching, importing or backfilling names, stop other writers and make a separate SQLite backup. Then run the one-time migration on the database you intend to upgrade.

```bash
bun run start migrate --db ./reviews.sqlite
```

The command operates on all apps. It restores missing playtimes that older versions recorded as zero and preserves explicit zeros. It checks each reconstructed review against the stored JSON before dropping the column. Unexpected fields, conflicting App IDs or mismatched values roll back the transaction. Inspect the reported review and resolve the discrepancy before retrying.

After committing, the command runs `VACUUM` to reclaim space. Allow extra disk space for the write-ahead log and temporary database. If compaction fails, the migration remains committed. Free space and run SQLite's `VACUUM` separately. Older downloader versions require the pre-migration backup.

## Handling Steam API changes

Fetch validates the entire response, including nested author, hardware and summary fields. An unexpected field, missing required value, wrong type or invalid JSON stops the run before that page or its cursor is saved. The error identifies the app and reports the validation issue. Look for `steam-rejected-<appid>-<uuid>.json` in the working directory. It contains the response body and may include player data. Keep it private.

After updating the schema and storage mapping, repeat the same fetch without `--fresh`. Keep `--refresh` for a refresh.

## Import and export

```bash
bun run start export 3263320 --language english --review-type negative
bun run start import reviews-3263320.ndjson
bun run start import custom-dump.json --appid 3263320
```

- Structured databases reconstruct reviews from columns and omit missing optional fields. Legacy databases use the stored review JSON. Key order and JSON formatting may change.
- Export defaults to NDJSON. Use `--output sample.json` for a JSON array and `--overwrite` to replace an existing file.
- Run `bun run start export` without an App ID to include all apps, with each review carrying its App ID.
- On import, rows without an App ID use `--appid` or a filename like `reviews-3263320.ndjson`. If you pass `--appid`, it must agree with any embedded IDs.
- Unknown fields stop the import. Invalid JSON array files and missing, invalid or conflicting App IDs also stop it. Earlier batches remain committed.
- Imports count malformed NDJSON lines as skipped. Other review validation failures, such as unpaired Unicode surrogates in review text, skip the affected rows and produce a summary warning.
- For a filename made entirely of digits or starting with a dash, include its directory, for example `./001` or `./-dump.ndjson`.

For direct SQLite queries, use `apps` for cached app names, `reviews` for structured review fields, `reviews_fts` for text search, and `scrape_state` for saved progress. Join `apps` to `reviews` on `appid`. See the [review field reference](docs/review-fields.md) for units, missing values, and collection metadata.

## Query stored reviews

Use an FTS5-enabled SQLite CLI with `-readonly -json` for machine-readable SQL queries.

```bash
sqlite3 -readonly -json ./reviews.sqlite "SELECT appid, COUNT(*) AS reviews FROM reviews GROUP BY appid"
sqlite3 -readonly -json ./reviews.sqlite <<'SQL'
SELECT recommendationid, review
FROM reviews
WHERE appid = 3263320 AND voted_up = 0
ORDER BY timestamp_created DESC
LIMIT 5;
SQL
```

See the [review analysis guide](docs/review-analysis.md) for examples of coverage checks, full-text searches, sampling, and recommendation trends.

## Help and development

```bash
bun run start --help
bun run start export --help
bun test
bun run typecheck
bun run check       # Biome: format, lint and import order
bun run check:fix   # apply formatting and safe fixes
```
