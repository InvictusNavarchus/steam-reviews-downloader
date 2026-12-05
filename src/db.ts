import { Database, type SQLQueryBindings } from "bun:sqlite";
import type { QuerySummary, ReviewRecord } from "./types.ts";

export type ScrapeStatus = "in_progress" | "completed";

export interface ScrapeQueryKey {
  filter: string;
  languages: string[];
  reviewType: string;
  purchaseType: string;
}

export interface ScrapeState {
  appid: number;
  query_signature: string;
  filter: string;
  languages: string;
  review_type: string;
  purchase_type: string;
  next_cursor: string | null;
  refresh_cursor: string | null;
  status: ScrapeStatus;
  pages_fetched: number;
  total_matching: number | null;
  query_summary_json: string | null;
  started_at: number;
  updated_at: number;
}

export interface UpsertBatchResult {
  inserted: number;
  updated: number;
  unchanged: number;
  updatedTimestampCount: number;
}

export interface SavePageOptions {
  appid: number;
  queryKey: ScrapeQueryKey;
  records: ReviewRecord[];
  nextCursor?: string;
  status: ScrapeStatus;
  querySummary?: QuerySummary;
  totalMatching?: number;
}

export interface SaveRefreshPageOptions {
  appid: number;
  queryKey: ScrapeQueryKey;
  records: ReviewRecord[];
  refreshCursor?: string;
  querySummary?: QuerySummary;
  totalMatching?: number;
}

export interface ExportReviewRow {
  appid: number;
  rawJson: string;
}

export interface ExportFilterOptions {
  appid?: number;
  language?: string;
  reviewType?: "all" | "positive" | "negative";
  limit?: number;
}

export interface AppStats {
  appid: number;
  name: string | null;
  total_reviews: number;
  positive_reviews: number;
  negative_reviews: number;
  earliest_created: number | null;
  latest_created: number | null;
  languages_count: number;
}

export interface SearchReviewResult {
  appid: number;
  recommendationid: string;
  language: string | null;
  voted_up: number | null;
  review: string | null;
  developer_response: string | null;
  timestamp_created: number | null;
  rank: number;
}

type ExtractedReviewColumns = {
  appid: number;
  recommendationid: string;
  author_steamid: string | null;
  author_num_reviews: number | null;
  author_playtime_forever: number | null;
  author_playtime_last_two_weeks: number | null;
  author_playtime_at_review: number | null;
  author_deck_playtime_at_review: number | null;
  author_last_played: number | null;
  language: string | null;
  review: string | null;
  timestamp_created: number | null;
  timestamp_updated: number | null;
  voted_up: number | null;
  votes_up: number | null;
  votes_funny: number | null;
  weighted_vote_score: number | null;
  comment_count: number | null;
  steam_purchase: number | null;
  received_for_free: number | null;
  written_during_early_access: number | null;
  developer_response: string | null;
  timestamp_dev_responded: number | null;
  primarily_steam_deck: number | null;
  refunded: number | null;
  hardware_json: string | null;
  raw_json: string;
  ingested_at: number;
};

export function buildQuerySignature(key: ScrapeQueryKey): string {
  const normalizedLanguages = [...key.languages]
    .map((lang) => lang.trim().toLowerCase())
    .filter((lang) => lang.length > 0)
    .sort();

  return JSON.stringify({
    filter: key.filter.toLowerCase(),
    languages: normalizedLanguages.length > 0 ? normalizedLanguages : ["all"],
    reviewType: key.reviewType.toLowerCase(),
    purchaseType: key.purchaseType.toLowerCase(),
  });
}

function asNullableInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value)) {
    return value;
  }
  return null;
}

function asNullableNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNullableBoolInt(value: unknown): number | null {
  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }
  return null;
}

function extractColumns(
  appid: number,
  record: ReviewRecord,
  ingestedAt: number
): ExtractedReviewColumns {
  const rawJson = JSON.stringify(record.raw);

  if (record.review) {
    const r = record.review;
    return {
      appid,
      recommendationid: r.recommendationid,
      author_steamid: r.author.steamid,
      author_num_reviews: r.author.num_reviews ?? null,
      author_playtime_forever: r.author.playtime_forever,
      author_playtime_last_two_weeks: r.author.playtime_last_two_weeks,
      author_playtime_at_review: r.author.playtime_at_review ?? null,
      author_deck_playtime_at_review: r.author.deck_playtime_at_review ?? null,
      author_last_played: r.author.last_played,
      language: r.language,
      review: r.review,
      timestamp_created: r.timestamp_created,
      timestamp_updated: r.timestamp_updated,
      voted_up: r.voted_up ? 1 : 0,
      votes_up: r.votes_up,
      votes_funny: r.votes_funny,
      weighted_vote_score: r.weighted_vote_score,
      comment_count: r.comment_count,
      steam_purchase: r.steam_purchase ? 1 : 0,
      received_for_free: r.received_for_free ? 1 : 0,
      written_during_early_access: r.written_during_early_access ? 1 : 0,
      developer_response: r.developer_response ?? null,
      timestamp_dev_responded: r.timestamp_dev_responded ?? null,
      primarily_steam_deck: r.primarily_steam_deck ? 1 : 0,
      refunded: r.refunded ? 1 : 0,
      hardware_json: r.hardware ? JSON.stringify(r.hardware) : null,
      raw_json: rawJson,
      ingested_at: ingestedAt,
    };
  }

  // Fallback extraction when strict Zod validation failed on a malformed row
  const raw = record.raw;
  const rawAuthor =
    typeof raw.author === "object" && raw.author !== null && !Array.isArray(raw.author)
      ? (raw.author as Record<string, unknown>)
      : undefined;

  const rawSteamId = rawAuthor?.steamid;
  const authorSteamId =
    typeof rawSteamId === "string" || typeof rawSteamId === "number"
      ? String(rawSteamId)
      : null;

  const rawHardware =
    typeof raw.hardware === "object" && raw.hardware !== null && !Array.isArray(raw.hardware)
      ? JSON.stringify(raw.hardware)
      : null;

  return {
    appid,
    recommendationid: record.recommendationid,
    author_steamid: authorSteamId,
    author_num_reviews: asNullableInt(rawAuthor?.num_reviews),
    author_playtime_forever: asNullableInt(rawAuthor?.playtime_forever),
    author_playtime_last_two_weeks: asNullableInt(rawAuthor?.playtime_last_two_weeks),
    author_playtime_at_review: asNullableInt(rawAuthor?.playtime_at_review),
    author_deck_playtime_at_review: asNullableInt(rawAuthor?.deck_playtime_at_review),
    author_last_played: asNullableInt(rawAuthor?.last_played),
    language: asNullableString(raw.language),
    review: asNullableString(raw.review),
    timestamp_created: asNullableInt(raw.timestamp_created),
    timestamp_updated: asNullableInt(raw.timestamp_updated),
    voted_up: asNullableBoolInt(raw.voted_up),
    votes_up: asNullableInt(raw.votes_up),
    votes_funny: asNullableInt(raw.votes_funny),
    weighted_vote_score: asNullableNumber(raw.weighted_vote_score),
    comment_count: asNullableInt(raw.comment_count),
    steam_purchase: asNullableBoolInt(raw.steam_purchase),
    received_for_free: asNullableBoolInt(raw.received_for_free),
    written_during_early_access: asNullableBoolInt(raw.written_during_early_access),
    developer_response: asNullableString(raw.developer_response),
    timestamp_dev_responded: asNullableInt(raw.timestamp_dev_responded),
    primarily_steam_deck: asNullableBoolInt(raw.primarily_steam_deck),
    refunded: asNullableBoolInt(raw.refunded),
    hardware_json: rawHardware,
    raw_json: rawJson,
    ingested_at: ingestedAt,
  };
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS apps (
  appid INTEGER PRIMARY KEY,
  name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reviews (
  appid INTEGER NOT NULL,
  recommendationid TEXT NOT NULL,
  author_steamid TEXT,
  author_num_reviews INTEGER,
  author_playtime_forever INTEGER,
  author_playtime_last_two_weeks INTEGER,
  author_playtime_at_review INTEGER,
  author_deck_playtime_at_review INTEGER,
  author_last_played INTEGER,
  language TEXT,
  review TEXT,
  timestamp_created INTEGER,
  timestamp_updated INTEGER,
  voted_up INTEGER,
  votes_up INTEGER,
  votes_funny INTEGER,
  weighted_vote_score REAL,
  comment_count INTEGER,
  steam_purchase INTEGER,
  received_for_free INTEGER,
  written_during_early_access INTEGER,
  developer_response TEXT,
  timestamp_dev_responded INTEGER,
  primarily_steam_deck INTEGER,
  refunded INTEGER,
  hardware_json TEXT,
  raw_json TEXT NOT NULL,
  ingested_at INTEGER NOT NULL,
  PRIMARY KEY (appid, recommendationid)
);

CREATE INDEX IF NOT EXISTS idx_reviews_appid_created
  ON reviews(appid, timestamp_created DESC);
CREATE INDEX IF NOT EXISTS idx_reviews_appid_updated
  ON reviews(appid, timestamp_updated DESC);
CREATE INDEX IF NOT EXISTS idx_reviews_appid_voted_up
  ON reviews(appid, voted_up);
CREATE INDEX IF NOT EXISTS idx_reviews_appid_language
  ON reviews(appid, language);
CREATE INDEX IF NOT EXISTS idx_reviews_appid_playtime
  ON reviews(appid, author_playtime_at_review);
CREATE INDEX IF NOT EXISTS idx_reviews_author
  ON reviews(author_steamid);

CREATE VIRTUAL TABLE IF NOT EXISTS reviews_fts USING fts5(
  review,
  developer_response,
  content='reviews',
  content_rowid='rowid'
);

CREATE TRIGGER IF NOT EXISTS reviews_fts_ai AFTER INSERT ON reviews BEGIN
  INSERT INTO reviews_fts(rowid, review, developer_response)
  VALUES (new.rowid, new.review, new.developer_response);
END;

CREATE TRIGGER IF NOT EXISTS reviews_fts_ad AFTER DELETE ON reviews BEGIN
  INSERT INTO reviews_fts(reviews_fts, rowid, review, developer_response)
  VALUES ('delete', old.rowid, old.review, old.developer_response);
END;

CREATE TRIGGER IF NOT EXISTS reviews_fts_au AFTER UPDATE ON reviews
WHEN old.review IS NOT new.review OR old.developer_response IS NOT new.developer_response
BEGIN
  INSERT INTO reviews_fts(reviews_fts, rowid, review, developer_response)
  VALUES ('delete', old.rowid, old.review, old.developer_response);
  INSERT INTO reviews_fts(rowid, review, developer_response)
  VALUES (new.rowid, new.review, new.developer_response);
END;

CREATE TABLE IF NOT EXISTS scrape_state (
  appid INTEGER NOT NULL,
  query_signature TEXT NOT NULL,
  filter TEXT NOT NULL,
  languages TEXT NOT NULL,
  review_type TEXT NOT NULL,
  purchase_type TEXT NOT NULL,
  next_cursor TEXT,
  refresh_cursor TEXT,
  status TEXT NOT NULL,
  pages_fetched INTEGER NOT NULL DEFAULT 0,
  total_matching INTEGER,
  query_summary_json TEXT,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (appid, query_signature)
);
`;

const UPSERT_REVIEW_SQL = `
INSERT INTO reviews (
  appid,
  recommendationid,
  author_steamid,
  author_num_reviews,
  author_playtime_forever,
  author_playtime_last_two_weeks,
  author_playtime_at_review,
  author_deck_playtime_at_review,
  author_last_played,
  language,
  review,
  timestamp_created,
  timestamp_updated,
  voted_up,
  votes_up,
  votes_funny,
  weighted_vote_score,
  comment_count,
  steam_purchase,
  received_for_free,
  written_during_early_access,
  developer_response,
  timestamp_dev_responded,
  primarily_steam_deck,
  refunded,
  hardware_json,
  raw_json,
  ingested_at
) VALUES (
  $appid,
  $recommendationid,
  $author_steamid,
  $author_num_reviews,
  $author_playtime_forever,
  $author_playtime_last_two_weeks,
  $author_playtime_at_review,
  $author_deck_playtime_at_review,
  $author_last_played,
  $language,
  $review,
  $timestamp_created,
  $timestamp_updated,
  $voted_up,
  $votes_up,
  $votes_funny,
  $weighted_vote_score,
  $comment_count,
  $steam_purchase,
  $received_for_free,
  $written_during_early_access,
  $developer_response,
  $timestamp_dev_responded,
  $primarily_steam_deck,
  $refunded,
  $hardware_json,
  $raw_json,
  $ingested_at
)
ON CONFLICT(appid, recommendationid) DO UPDATE SET
  author_steamid = excluded.author_steamid,
  author_num_reviews = excluded.author_num_reviews,
  author_playtime_forever = excluded.author_playtime_forever,
  author_playtime_last_two_weeks = excluded.author_playtime_last_two_weeks,
  author_playtime_at_review = excluded.author_playtime_at_review,
  author_deck_playtime_at_review = excluded.author_deck_playtime_at_review,
  author_last_played = excluded.author_last_played,
  language = excluded.language,
  review = excluded.review,
  timestamp_created = excluded.timestamp_created,
  timestamp_updated = excluded.timestamp_updated,
  voted_up = excluded.voted_up,
  votes_up = excluded.votes_up,
  votes_funny = excluded.votes_funny,
  weighted_vote_score = excluded.weighted_vote_score,
  comment_count = excluded.comment_count,
  steam_purchase = excluded.steam_purchase,
  received_for_free = excluded.received_for_free,
  written_during_early_access = excluded.written_during_early_access,
  developer_response = excluded.developer_response,
  timestamp_dev_responded = excluded.timestamp_dev_responded,
  primarily_steam_deck = excluded.primarily_steam_deck,
  refunded = excluded.refunded,
  hardware_json = excluded.hardware_json,
  raw_json = excluded.raw_json,
  ingested_at = excluded.ingested_at
WHERE reviews.timestamp_updated IS NULL
   OR (excluded.timestamp_updated IS NOT NULL AND excluded.timestamp_updated >= reviews.timestamp_updated)
`;

const UPSERT_SCRAPE_STATE_SQL = `
INSERT INTO scrape_state (
  appid,
  query_signature,
  filter,
  languages,
  review_type,
  purchase_type,
  next_cursor,
  refresh_cursor,
  status,
  pages_fetched,
  total_matching,
  query_summary_json,
  started_at,
  updated_at
) VALUES (
  $appid,
  $query_signature,
  $filter,
  $languages,
  $review_type,
  $purchase_type,
  $next_cursor,
  NULL,
  $status,
  1,
  $total_matching,
  $query_summary_json,
  $now,
  $now
)
ON CONFLICT(appid, query_signature) DO UPDATE SET
  next_cursor = excluded.next_cursor,
  status = excluded.status,
  pages_fetched = scrape_state.pages_fetched + 1,
  total_matching = COALESCE(excluded.total_matching, scrape_state.total_matching),
  query_summary_json = COALESCE(excluded.query_summary_json, scrape_state.query_summary_json),
  updated_at = excluded.updated_at
`;

const UPSERT_REFRESH_STATE_SQL = `
INSERT INTO scrape_state (
  appid,
  query_signature,
  filter,
  languages,
  review_type,
  purchase_type,
  next_cursor,
  refresh_cursor,
  status,
  pages_fetched,
  total_matching,
  query_summary_json,
  started_at,
  updated_at
) VALUES (
  $appid,
  $query_signature,
  $filter,
  $languages,
  $review_type,
  $purchase_type,
  NULL,
  $refresh_cursor,
  'completed',
  0,
  $total_matching,
  $query_summary_json,
  $now,
  $now
)
ON CONFLICT(appid, query_signature) DO UPDATE SET
  refresh_cursor = excluded.refresh_cursor,
  total_matching = COALESCE(excluded.total_matching, scrape_state.total_matching),
  query_summary_json = COALESCE(excluded.query_summary_json, scrape_state.query_summary_json),
  updated_at = excluded.updated_at
`;

export class ReviewsDatabase implements Disposable {
  readonly db: Database;

  private readonly selectExistingStmt;
  private readonly upsertReviewStmt;
  private readonly upsertScrapeStateStmt;
  private readonly upsertRefreshStateStmt;
  private readonly savePageTx;
  private readonly saveRefreshPageTx;
  private readonly upsertBatchTx;

  constructor(filename = "reviews.sqlite", { create = true } = {}) {
    this.db = new Database(filename, { create, strict: true });
    this.db.run("PRAGMA journal_mode = WAL;");
    this.db.run("PRAGMA synchronous = NORMAL;");
    this.db.run("PRAGMA busy_timeout = 5000;");
    this.db.run("PRAGMA foreign_keys = ON;");
    this.db.run(SCHEMA_SQL);

    // Lightweight migration for databases created before refresh_cursor existed
    const scrapeStateColumns = this.db
      .query<{ name: string }, []>("PRAGMA table_info(scrape_state)")
      .all();
    if (!scrapeStateColumns.some((col) => col.name === "refresh_cursor")) {
      this.db.run("ALTER TABLE scrape_state ADD COLUMN refresh_cursor TEXT;");
    }

    this.selectExistingStmt = this.db.prepare<
      { timestamp_updated: number | null },
      [number, string]
    >(
      "SELECT timestamp_updated FROM reviews WHERE appid = ? AND recommendationid = ?"
    );
    this.upsertReviewStmt = this.db.prepare(UPSERT_REVIEW_SQL);
    this.upsertScrapeStateStmt = this.db.prepare(UPSERT_SCRAPE_STATE_SQL);
    this.upsertRefreshStateStmt = this.db.prepare(UPSERT_REFRESH_STATE_SQL);

    this.upsertBatchTx = this.db.transaction(
      (appid: number, records: ReviewRecord[]): UpsertBatchResult => {
        return this.upsertRecordsInternal(appid, records);
      }
    );

    this.savePageTx = this.db.transaction(
      (options: SavePageOptions): UpsertBatchResult => {
        const result = this.upsertRecordsInternal(options.appid, options.records);
        const now = Math.floor(Date.now() / 1000);
        const querySignature = buildQuerySignature(options.queryKey);

        this.upsertScrapeStateStmt.run({
          appid: options.appid,
          query_signature: querySignature,
          filter: options.queryKey.filter.toLowerCase(),
          languages: options.queryKey.languages.join(","),
          review_type: options.queryKey.reviewType.toLowerCase(),
          purchase_type: options.queryKey.purchaseType.toLowerCase(),
          next_cursor: options.nextCursor ?? null,
          status: options.status,
          total_matching: options.totalMatching ?? null,
          query_summary_json: options.querySummary
            ? JSON.stringify(options.querySummary)
            : null,
          now,
        });

        return result;
      }
    );

    this.saveRefreshPageTx = this.db.transaction(
      (options: SaveRefreshPageOptions): UpsertBatchResult => {
        const result = this.upsertRecordsInternal(options.appid, options.records);
        const now = Math.floor(Date.now() / 1000);
        const querySignature = buildQuerySignature(options.queryKey);

        this.upsertRefreshStateStmt.run({
          appid: options.appid,
          query_signature: querySignature,
          filter: options.queryKey.filter.toLowerCase(),
          languages: options.queryKey.languages.join(","),
          review_type: options.queryKey.reviewType.toLowerCase(),
          purchase_type: options.queryKey.purchaseType.toLowerCase(),
          refresh_cursor: options.refreshCursor ?? null,
          total_matching: options.totalMatching ?? null,
          query_summary_json: options.querySummary
            ? JSON.stringify(options.querySummary)
            : null,
          now,
        });

        return result;
      }
    );
  }

  private upsertRecordsInternal(
    appid: number,
    records: ReviewRecord[]
  ): UpsertBatchResult {
    const now = Math.floor(Date.now() / 1000);
    let inserted = 0;
    let updated = 0;
    let unchanged = 0;
    let updatedTimestampCount = 0;

    for (const record of records) {
      const cols = extractColumns(appid, record, now);
      const existing = this.selectExistingStmt.get(appid, cols.recommendationid);

      if (!existing) {
        inserted++;
      } else {
        const incomingTs = cols.timestamp_updated;
        const existingTs = existing.timestamp_updated;

        // Never regress a newer stored review with a strictly older or missing-timestamp copy
        if (existingTs !== null && (incomingTs === null || incomingTs < existingTs)) {
          unchanged++;
          continue;
        }

        const hasNewerTimestamp =
          incomingTs !== null && (existingTs === null || incomingTs > existingTs);

        if (hasNewerTimestamp) {
          updatedTimestampCount++;
          updated++;
        } else {
          unchanged++;
        }
      }

      this.upsertReviewStmt.run(cols);
    }

    return { inserted, updated, unchanged, updatedTimestampCount };
  }

  /**
   * Atomically upserts all reviews on a page and updates scrape_state cursor/status.
   */
  savePage(options: SavePageOptions): UpsertBatchResult {
    return this.savePageTx(options);
  }

  /**
   * Atomically upserts reviews from a refresh page and checkpoints refresh_cursor
   * without disturbing historical scrape_state next_cursor or status.
   */
  saveRefreshPage(options: SaveRefreshPageOptions): UpsertBatchResult {
    return this.saveRefreshPageTx(options);
  }

  clearRefreshCursor(appid: number, queryKey: ScrapeQueryKey): void {
    const querySignature = buildQuerySignature(queryKey);
    const now = Math.floor(Date.now() / 1000);
    this.db
      .query(
        `UPDATE scrape_state
         SET refresh_cursor = NULL,
             updated_at = $now
         WHERE appid = $appid AND query_signature = $query_signature`
      )
      .run({ appid, query_signature: querySignature, now });
  }

  /**
   * Atomically upserts a batch of reviews without modifying scrape_state cursor.
   * Used by incremental --refresh and file imports.
   */
  upsertBatch(appid: number, records: ReviewRecord[]): UpsertBatchResult {
    return this.upsertBatchTx(appid, records);
  }

  getScrapeState(appid: number, queryKey: ScrapeQueryKey): ScrapeState | null {
    const querySignature = buildQuerySignature(queryKey);
    return (
      this.db
        .query<ScrapeState, [number, string]>(
          "SELECT * FROM scrape_state WHERE appid = ? AND query_signature = ?"
        )
        .get(appid, querySignature) ?? null
    );
  }

  markScrapeCompleted(
    appid: number,
    queryKey: ScrapeQueryKey,
    totalMatching?: number,
    querySummary?: QuerySummary
  ): void {
    const now = Math.floor(Date.now() / 1000);
    const querySignature = buildQuerySignature(queryKey);
    const existing = this.getScrapeState(appid, queryKey);

    if (existing) {
      this.db
        .query(
          `UPDATE scrape_state
           SET status = 'completed',
               next_cursor = NULL,
               total_matching = COALESCE($total_matching, total_matching),
               query_summary_json = COALESCE($query_summary_json, query_summary_json),
               updated_at = $now
           WHERE appid = $appid AND query_signature = $query_signature`
        )
        .run({
          appid,
          query_signature: querySignature,
          total_matching: totalMatching ?? null,
          query_summary_json: querySummary ? JSON.stringify(querySummary) : null,
          now,
        });
      return;
    }

    this.db
      .query(
        `INSERT INTO scrape_state (
           appid, query_signature, filter, languages, review_type, purchase_type,
           next_cursor, status, pages_fetched, total_matching, query_summary_json,
           started_at, updated_at
         ) VALUES (
           $appid, $query_signature, $filter, $languages, $review_type, $purchase_type,
           NULL, 'completed', 0, $total_matching, $query_summary_json, $now, $now
         )`
      )
      .run({
        appid,
        query_signature: querySignature,
        filter: queryKey.filter.toLowerCase(),
        languages: queryKey.languages.join(","),
        review_type: queryKey.reviewType.toLowerCase(),
        purchase_type: queryKey.purchaseType.toLowerCase(),
        total_matching: totalMatching ?? null,
        query_summary_json: querySummary ? JSON.stringify(querySummary) : null,
        now,
      });
  }

  /**
   * Updates summary metadata on an existing scrape_state row without touching cursor/status.
   */
  touchRefreshMetadata(
    appid: number,
    queryKey: ScrapeQueryKey,
    totalMatching?: number,
    querySummary?: QuerySummary
  ): void {
    const querySignature = buildQuerySignature(queryKey);
    const now = Math.floor(Date.now() / 1000);
    this.db
      .query(
        `UPDATE scrape_state
         SET total_matching = COALESCE($total_matching, total_matching),
             query_summary_json = COALESCE($query_summary_json, query_summary_json),
             updated_at = $now
         WHERE appid = $appid AND query_signature = $query_signature`
      )
      .run({
        appid,
        query_signature: querySignature,
        total_matching: totalMatching ?? null,
        query_summary_json: querySummary ? JSON.stringify(querySummary) : null,
        now,
      });
  }

  resetScrapeState(appid: number, queryKey: ScrapeQueryKey): void {
    const querySignature = buildQuerySignature(queryKey);
    this.db
      .query("DELETE FROM scrape_state WHERE appid = ? AND query_signature = ?")
      .run(appid, querySignature);
  }

  countReviews(appid?: number): number {
    if (appid !== undefined) {
      const row = this.db
        .query<{ count: number }, [number]>(
          "SELECT COUNT(*) AS count FROM reviews WHERE appid = ?"
        )
        .get(appid);
      return row?.count ?? 0;
    }
    const row = this.db
      .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM reviews")
      .get();
    return row?.count ?? 0;
  }

  /**
   * Counts stored reviews matching a specific scrape query's filters
   * (language, reviewType, purchaseType).
   */
  countReviewsForQuery(appid: number, queryKey: ScrapeQueryKey): number {
    const clauses: string[] = ["appid = ?"];
    const params: SQLQueryBindings[] = [appid];

    const normalizedLanguages = queryKey.languages
      .map((lang) => lang.trim().toLowerCase())
      .filter((lang) => lang.length > 0 && lang !== "all");

    if (normalizedLanguages.length > 0) {
      const placeholders = normalizedLanguages.map(() => "?").join(", ");
      clauses.push(`LOWER(language) IN (${placeholders})`);
      params.push(...normalizedLanguages);
    }

    const reviewType = queryKey.reviewType.toLowerCase();
    if (reviewType === "positive") {
      clauses.push("voted_up = 1");
    } else if (reviewType === "negative") {
      clauses.push("voted_up = 0");
    }

    const purchaseType = queryKey.purchaseType.toLowerCase();
    if (purchaseType === "steam") {
      clauses.push("steam_purchase = 1");
    } else if (purchaseType === "non_steam") {
      clauses.push("steam_purchase = 0");
    }

    const row = this.db
      .query<{ count: number }, SQLQueryBindings[]>(
        `SELECT COUNT(*) AS count FROM reviews WHERE ${clauses.join(" AND ")}`
      )
      .get(...params);
    return row?.count ?? 0;
  }

  /**
   * Streams { appid, rawJson } rows matching optional filters without loading all rows into memory.
   */
  *iterateExportRecords(
    options: ExportFilterOptions = {}
  ): Generator<ExportReviewRow, void, unknown> {
    const clauses: string[] = [];
    const params: SQLQueryBindings[] = [];

    if (options.appid !== undefined) {
      clauses.push("appid = ?");
      params.push(options.appid);
    }

    if (options.language && options.language.toLowerCase() !== "all") {
      clauses.push("language = ?");
      params.push(options.language);
    }

    if (options.reviewType === "positive") {
      clauses.push("voted_up = 1");
    } else if (options.reviewType === "negative") {
      clauses.push("voted_up = 0");
    }

    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    let limitClause = "";
    if (options.limit !== undefined && options.limit > 0) {
      limitClause = "LIMIT ?";
      params.push(options.limit);
    }

    const sql = `
      SELECT appid, raw_json
      FROM reviews
      ${whereClause}
      ORDER BY appid ASC, timestamp_created DESC, recommendationid DESC
      ${limitClause}
    `;

    const stmt = this.db.prepare<{ appid: number; raw_json: string }, SQLQueryBindings[]>(sql);
    try {
      for (const row of stmt.iterate(...params)) {
        yield { appid: row.appid, rawJson: row.raw_json };
      }
    } finally {
      stmt.finalize();
    }
  }

  /**
   * Streams raw_json strings matching optional filters without loading all rows into memory.
   */
  *iterateRawJson(options: ExportFilterOptions = {}): Generator<string, void, unknown> {
    for (const row of this.iterateExportRecords(options)) {
      yield row.rawJson;
    }
  }

  /**
   * Full-text search over review text and developer responses via FTS5.
   */
  searchReviews(
    ftsQuery: string,
    options: { appid?: number; limit?: number } = {}
  ): SearchReviewResult[] {
    const params: SQLQueryBindings[] = [ftsQuery];
    let appFilter = "";

    if (options.appid !== undefined) {
      appFilter = "AND r.appid = ?";
      params.push(options.appid);
    }

    const limit = options.limit && options.limit > 0 ? options.limit : 50;
    params.push(limit);

    return this.db
      .query<SearchReviewResult, SQLQueryBindings[]>(
        `SELECT
           r.appid,
           r.recommendationid,
           r.language,
           r.voted_up,
           r.review,
           r.developer_response,
           r.timestamp_created,
           bm25(reviews_fts) AS rank
         FROM reviews_fts
         JOIN reviews r ON r.rowid = reviews_fts.rowid
         WHERE reviews_fts MATCH ?
         ${appFilter}
         ORDER BY rank
         LIMIT ?`
      )
      .all(...params);
  }

  getAppName(appid: number): string | null {
    return this.db.query<{ name: string }, [number]>("SELECT name FROM apps WHERE appid = ?")
      .get(appid)?.name ?? null;
  }

  saveAppName(appid: number, name: string): void {
    this.db.run(
      `INSERT INTO apps (appid, name) VALUES (?, ?)
       ON CONFLICT(appid) DO UPDATE SET name = excluded.name`,
      [appid, name]
    );
  }

  getAppStats(appid?: number): AppStats[] {
    const params = appid === undefined ? [] : [appid];
    return this.db
      .query<AppStats, number[]>(
        `SELECT counts.*, apps.name
         FROM (
           SELECT
             appid,
             COUNT(*) AS total_reviews,
             SUM(CASE WHEN voted_up = 1 THEN 1 ELSE 0 END) AS positive_reviews,
             SUM(CASE WHEN voted_up = 0 THEN 1 ELSE 0 END) AS negative_reviews,
             MIN(timestamp_created) AS earliest_created,
             MAX(timestamp_created) AS latest_created,
             COUNT(DISTINCT language) AS languages_count
           FROM reviews
           ${appid === undefined ? "" : "WHERE appid = ?"}
           GROUP BY appid
         ) AS counts
         LEFT JOIN apps ON apps.appid = counts.appid
         ORDER BY counts.appid ASC`
      )
      .all(...params);
  }

  listScrapeStates(appid?: number): ScrapeState[] {
    if (appid !== undefined) {
      return this.db
        .query<ScrapeState, [number]>(
          "SELECT * FROM scrape_state WHERE appid = ? ORDER BY updated_at DESC"
        )
        .all(appid);
    }

    return this.db
      .query<ScrapeState, []>(
        "SELECT * FROM scrape_state ORDER BY appid ASC, updated_at DESC"
      )
      .all();
  }

  close(): void {
    this.db.close();
  }

  [Symbol.dispose](): void {
    this.close();
  }
}

/**
 * Infers a Steam App ID from common filenames like `reviews-751780.ndjson` or `reviews-751780.json`.
 */
export function inferAppIdFromPath(filePath: string): number | undefined {
  const match = /(?:^|[/\\])reviews-(\d+)\.(?:ndjson|json|txt)$/i.exec(filePath);
  if (!match?.[1]) {
    return undefined;
  }
  const appid = Number(match[1]);
  return Number.isSafeInteger(appid) && appid > 0 ? appid : undefined;
}
