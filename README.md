# steam-reviews-downloader

High-performance Steam reviews downloader built with **Bun**, **TypeScript**, **bun:sqlite**, **Ky (v2)**, and **Zod (v4)**.

Uses Valve's [`IUserReviewsService/GetAppReviews/v1`](https://partner.steamgames.com/doc/store/getreviews) endpoint and ingests directly into a **SQLite (WAL + FTS5)** database for crash-safe resumability, incremental refreshes, fast SQL/AI analysis, and optional lossless `NDJSON` / `JSON` export.

---

## Features

- **SQLite-First Ingestion (`bun:sqlite`)**: Zero external DB dependencies, WAL mode, atomic per-page commits (reviews + cursor saved together).
- **Crash-Safe Resume & Incremental Refresh**: Hit `Ctrl+C` or lose network mid-scrape, then re-run the same command to pick up right where it stopped. Use `--refresh` to pull only newly posted (`recent`) or edited (`updated`) reviews.
- **API-Drift Resilient**: Uses `z.looseObject(...)` and per-review forgiving parsing, storing flat queryable columns alongside untouched `raw_json` for unknown fields and recoverable review records (items missing a valid `recommendationid` or invalid page envelopes may still be skipped or fail).
- **Built-in Full-Text Search (FTS5)**: `reviews_fts` stays synced via triggers for fast keyword/topic searches by you or AI agents.
- **Lossless Export & Legacy Import**: Stream filtered slices to `ndjson` or `json`, or import existing `.ndjson` / `.json` dumps straight into SQLite.
- **Rate-Limit Resilient**: Exponential backoff with jitter on HTTP `429` and `5xx` errors, plus duplicate/cursor loop protection.

---

## Installation

```bash
bun install
```

---

## CLI Usage

Run `bun run start --help` for the command list and `bun run start <command> --help` for options.
Pass the App ID to `fetch` as a positional argument or with `--appid` (`-a`).
Use `--appid` to select an app for `export`, `import`, or `stats`.

### 1. Fetch & Resume (`fetch`, default command)

Download all reviews for an app into `./reviews.sqlite` (defaults to `--limit 0` = all reviews, `--db ./reviews.sqlite`):

```bash
# Shorthand (bare <appid> defaults to 'fetch')
bun run start 3263320

# Explicit subcommand with options
bun run start fetch 3263320 --filter recent --language english

# Store into a dedicated per-app database instead of the shared reviews.sqlite
bun run start fetch 3263320 --db reviews-3263320.sqlite
```

If a fetch stops (`Ctrl+C`, network error, or `--limit`), re-run it with the same database, App ID, and filters to resume from the last committed cursor. A completed fetch skips further requests for that query. Use `--refresh` to check for new reviews.

### 2. Refresh Newest Reviews (`--refresh`)

Pull only newly posted reviews (`--filter recent`) or newly posted + edited reviews (`--filter updated`), stopping automatically once already-stored reviews are reached:

```bash
bun run start fetch 3263320 --refresh
bun run start fetch 3263320 --filter updated --refresh
```

A stopped refresh resumes when you repeat the refresh command. Use `--fresh` to reset the saved cursor and start again from page 1 while keeping stored reviews:

```bash
bun run start fetch 3263320 --fresh
```

### 3. Export to NDJSON or JSON (`export`)

Stream lossless `raw_json` records from SQLite into `.ndjson` (default) or `.json`. Single-app exports (`--appid <id>`) emit Steam's untouched raw review objects; all-app exports (omitting `--appid`) include each row's `appid` so multi-app dumps identify each game and can round-trip on `import`:

```bash
# Export all English negative reviews for app 3263320 to NDJSON
bun run start export --appid 3263320 --language english --review-type negative --format ndjson

# Export up to 500 reviews as formatted JSON array
bun run start export --appid 3263320 --limit 500 --output sample.json
```

The output extension selects JSON or NDJSON when `--format` is omitted. Pass `--overwrite` to replace an existing export. `export` and `stats` require an existing database. Use `fetch` or `import` to create one.

### 4. Import Existing NDJSON / JSON Files (`import`)

Load existing dumps into SQLite using the App ID embedded in each review. For rows without an App ID, pass `--appid` or use a filename matching `reviews-<appid>.<ext>`. An explicit `--appid` must agree with embedded IDs. The importer streams `.ndjson` files line by line and loads `.json` arrays into memory before batching.

```bash
bun run start import reviews-751780.ndjson
bun run start import custom-dump.json --appid 751780
```

### 5. Inspect Stored Apps & Resume State (`stats`)

```bash
bun run start stats
bun run start stats --appid 3263320
```

---

### CLI Flags Reference

#### `fetch`
| Flag | Short | Default | Description |
| :--- | :--- | :--- | :--- |
| `--appid` | `-a` | *required if no positional App ID* | Steam App ID to fetch reviews for |
| `--db` | | `./reviews.sqlite` | SQLite database file path |
| `--limit` | `-l` | `0` | Max reviews to fetch this run (`0` for unlimited) |
| `--filter` | `-f` | `recent` | Sort order: `recent`, `helpful`, `updated`, `funny` |
| `--language` | | `all` | API language code (e.g. `english`, `schinese`) or `all` |
| `--review-type` | | `all` | Filter sentiment: `all`, `positive`, `negative` |
| `--purchase-type` | | `all` | Purchase source: `all`, `steam`, `non_steam` |
| `--refresh` | | `false` | Pull only newest/edited reviews (`recent` / `updated` only) |
| `--fresh` | | `false` | Reset saved cursor and restart from page 1 |
| `--delay` | `-d` | `750` | Delay between consecutive page requests in ms |
| `--api-key` | `-k` | `STEAM_API_KEY` env | Optional Steamworks Web API key |

#### `export`
| Flag | Short | Default | Description |
| :--- | :--- | :--- | :--- |
| `--db` | | `./reviews.sqlite` | SQLite database file path |
| `--appid` | `-a` | *all apps* | Filter by Steam App ID |
| `--format` | | From `.ndjson` or `.json`, otherwise `ndjson` | Output format. Must agree with a recognized output extension. |
| `--output` | `-o` | `reviews[-<appid>].<ext>` | Output file path |
| `--overwrite` | | `false` | Replace an existing output file |
| `--language` | | `all` | Filter by language |
| `--review-type` | | `all` | Filter sentiment: `all`, `positive`, `negative` |
| `--limit` | `-l` | `0` | Max reviews to export (`0` for unlimited) |

---

## SQLite Schema & Example Queries

The database contains three objects:
- **`reviews`**: Flat columns (`appid`, `recommendationid`, `author_steamid`, `author_num_reviews`, `author_playtime_forever`, `author_playtime_last_two_weeks`, `author_playtime_at_review`, `author_deck_playtime_at_review`, `author_last_played`, `language`, `review`, `timestamp_created`, `timestamp_updated`, `voted_up`, `votes_up`, `votes_funny`, `weighted_vote_score`, `comment_count`, `steam_purchase`, `received_for_free`, `written_during_early_access`, `developer_response`, `timestamp_dev_responded`, `primarily_steam_deck`, `refunded`, `hardware_json`, `ingested_at`) plus lossless **`raw_json`**. Regular indexes cover `(appid, timestamp_created DESC)`, `(appid, timestamp_updated DESC)`, `(appid, voted_up)`, `(appid, language)`, `(appid, author_playtime_at_review)`, and `(author_steamid)`.
- **`reviews_fts`**: External-content FTS5 full-text index over `review` and `developer_response`.
- **`scrape_state`**: Resume cursor (`next_cursor`), partial-refresh continuation cursor (`refresh_cursor`), status (`in_progress` / `completed`), `pages_fetched`, and `query_summary_json` per `(appid, query_signature)`.

Example queries (great for `sqlite3` or AI agents):

```sql
-- Sentiment breakdown by language for one game
SELECT language, COUNT(*) AS total, ROUND(AVG(voted_up) * 100, 1) AS pct_positive
FROM reviews
WHERE appid = 751780
GROUP BY language
ORDER BY total DESC;

-- Full-text search for negative reviews mentioning crashes/freezes with >= 2h playtime
SELECT r.recommendationid, r.author_playtime_at_review / 60 AS hours, r.review
FROM reviews_fts
JOIN reviews r ON r.rowid = reviews_fts.rowid
WHERE reviews_fts MATCH 'crash OR freeze'
  AND r.appid = 751780
  AND r.voted_up = 0
  AND r.author_playtime_at_review >= 120
ORDER BY r.votes_up DESC
LIMIT 20;
```

---

## Programmatic Usage

Import [`SteamReviewsClient`](src/client.ts) and [`ReviewsDatabase`](src/db.ts) directly:

```ts
import {
  EUserReviewsAppReviewsFilter,
  ReviewsDatabase,
  SteamReviewsClient,
} from "./index.ts";

const client = new SteamReviewsClient();
using db = new ReviewsDatabase("reviews.sqlite");

for await (const page of client.iteratePages({
  appid: 3263320,
  filter: EUserReviewsAppReviewsFilter.Recent,
})) {
  db.upsertBatch(3263320, page.reviews);
}

const crashMentions = db.searchReviews("crash OR freeze", { appid: 3263320, limit: 10 });
console.log(crashMentions);
```

---

## Development & Testing

```bash
# Run unit & CLI pipeline tests
bun test

# Run type checker
bun run typecheck
```
