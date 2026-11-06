# steam-reviews-downloader

High-performance Steam reviews downloader built with modern **Bun**, **TypeScript**, **Ky (v2)**, and **Zod (v4)**.

Uses Valve's official, modern [`IUserReviewsService/GetAppReviews/v1`](https://partner.steamgames.com/doc/store/getreviews) service endpoint to download reviews with structured JSON, cursor-based pagination, automatic rate-limit retries, and runtime schema validation.

---

## Features

- **Modern Stack**: Powered by Bun 1.4+, Ky 2.2, and Zod 4.6 with Standard Schema integration.
- **Fast & Lightweight**: Fetches up to 100 reviews per request (10x faster than HTML scraping).
- **Type-Safe**: Full TypeScript types inferred directly from Zod validation schemas.
- **Robust Pagination**: Cursor-based infinite loop protection and duplicate deduplication.
- **Rate-Limit Resilient**: Exponential backoff with jitter on HTTP `429` and `5xx` errors.
- **Streaming Output**: Supports both formatted `JSON` and newline-delimited `NDJSON` streaming for large datasets.

---

## Installation

```bash
bun install
```

---

## CLI Usage

### Basic Usage

Download the 100 most recent reviews for an app (e.g. *Carry The Glass*, App ID `3263320`):

```bash
bun run src/index.ts 3263320
```

This saves `reviews-3263320.json` in the current directory.

### Advanced Examples

```bash
# Download 500 reviews sorted by helpfulness
bun run src/index.ts 3263320 --limit 500 --filter helpful

# Stream all reviews without limit into an NDJSON file
bun run src/index.ts 3263320 --limit 0 --format ndjson --output reviews.ndjson

# Download only English positive reviews from Steam purchasers
bun run src/index.ts 1086940 --language english --review-type positive --purchase-type steam
```

### CLI Options

| Flag | Short | Default | Description |
| :--- | :--- | :--- | :--- |
| `--appid` | `-a` | *required* | Steam App ID to fetch reviews for |
| `--limit` | `-l` | `100` | Max reviews to download (`0` for unlimited) |
| `--filter` | `-f` | `recent` | Sort order: `recent`, `helpful`, `updated`, `funny` |
| `--language`| | `all` | API language code (e.g. `english`, `schinese`) or `all` |
| `--review-type` | | `all` | Filter sentiment: `all`, `positive`, `negative` |
| `--purchase-type` | | `all` | Purchase source: `all`, `steam`, `non_steam` |
| `--format` | | `json` | Output format: `json` or `ndjson` |
| `--output` | `-o` | `reviews-<appid>.<ext>` | Output file path |
| `--delay` | `-d` | `300` | Delay between consecutive batch requests in ms |
| `--api-key`| `-k` | `STEAM_API_KEY` env | Optional Steamworks Web API key |
| `--help` | `-h` | | Show help menu |

---

## Programmatic Usage

You can import and use [`SteamReviewsClient`](file:///home/invictus/scraping/steam-reviews-downloader/src/client.ts) in your own TypeScript applications:

```ts
import { SteamReviewsClient, EUserReviewsAppReviewsFilter } from "./src/index.ts";

const client = new SteamReviewsClient();

// Stream reviews using an async generator
for await (const review of client.iterateReviews({
  appid: 3263320,
  limit: 250,
  filter: EUserReviewsAppReviewsFilter.Recent,
})) {
  console.log(`[${review.voted_up ? "👍" : "👎"}] ${review.author.steamid}: ${review.review.slice(0, 60)}...`);
}
```

---

## Development & Testing

```bash
# Run unit tests
bun test

# Run type checker
bun run typecheck
```
