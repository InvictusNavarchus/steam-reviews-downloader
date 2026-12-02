import { parseArgs, type ParseArgsConfig } from "util";
import { lstatSync, statSync } from "node:fs";
import { link, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { DEFAULT_DELAY_MS, parseReviewRecord, SteamReviewsClient } from "./client.ts";
import {
  inferAppIdFromPath,
  ReviewsDatabase,
  type ScrapeQueryKey,
} from "./db.ts";
import {
  EUserReviewsAppReviewsFilter,
  EUserReviewsPurchaseType,
  EUserReviewsReviewType,
} from "./enums.ts";
import type { QuerySummary, ReviewRecord } from "./types.ts";

const DEFAULT_DB_FILE = "reviews.sqlite";
const IMPORT_BATCH_SIZE = 1000;

const commandHelp = {
  fetch: `Usage: bun run start fetch <appid> [options]
       bun run start fetch --appid <appid> [options]
       bun run start <appid> [options]

Fetch reviews into SQLite. Re-run the same query to resume an incomplete fetch.
Use --refresh after a completed fetch to check for new or edited reviews.
Use --fresh to restart at page 1 while keeping stored reviews.

Options:
  -a, --appid <number>          Steam App ID (e.g. 3263320)
      --db <file>               SQLite database path (default: ./reviews.sqlite)
  -l, --limit <number>          Max reviews to fetch this run (default: 0 = unlimited)
  -f, --filter <type>           Sort filter: recent, helpful, updated, funny (default: recent)
      --language <lang>         Language code (e.g. english, schinese) or 'all' (default: all)
      --review-type <type>      Review type: all, positive, negative (default: all)
      --purchase-type <type>    Purchase type: all, steam, non_steam (default: all)
      --refresh                 Pull newest/edited reviews (recent/updated only); resumes a pending refresh
      --fresh                   Reset saved resume cursor and restart from page 1
  -d, --delay <ms>              Delay between batch requests in ms (default: ${DEFAULT_DELAY_MS})
  -k, --api-key <key>           Optional Steam API key (defaults to STEAM_API_KEY env)`,
  export: `Usage: bun run start export [options]

Export stored reviews to a file.

Options:
      --db <file>               SQLite database path (default: ./reviews.sqlite)
  -a, --appid <number>          Filter by Steam App ID (omit to export all apps with per-row appid)
      --format <format>         Output format: ndjson or json (from output extension, or ndjson)
  -o, --output <file>           Output file path (default: ./reviews[-<appid>].<format>)
      --overwrite               Replace an existing output file
      --language <lang>         Filter by language (default: all)
      --review-type <type>      Filter sentiment: all, positive, negative (default: all)
  -l, --limit <number>          Max reviews to export (default: 0 = unlimited)`,
  import: `Usage: bun run start import <file> [options]

Import a JSON array or NDJSON dump into SQLite.

Options:
      --db <file>               SQLite database path (default: ./reviews.sqlite)
  -a, --appid <number>          App ID for rows without one. Must match embedded App IDs.

When --appid is omitted, rows without an App ID use a reviews-<appid>.<ext> filename.`,
  stats: `Usage: bun run start stats [options]

Show stored review counts and fetch progress.

Options:
      --db <file>               SQLite database path (default: ./reviews.sqlite)
  -a, --appid <number>          Optional Steam App ID filter`,
};

type Command = keyof typeof commandHelp;

function isCommand(arg: string | undefined): arg is Command {
  return arg !== undefined && Object.hasOwn(commandHelp, arg);
}

function printUsage(command?: Command): void {
  if (command) {
    console.log(`${commandHelp[command]}\n  -h, --help                    Show this help`);
    return;
  }

  console.log(`Steam Reviews Downloader

Usage: bun run start <command> [options]
       bun run start <appid> [options]

Commands:
  fetch <appid>  Fetch or resume reviews
  export         Export stored reviews
  import <file>  Import a review dump
  stats          Show stored reviews and fetch progress

Run 'bun run start <command> --help' for command options.`);
}

function parseFilter(filterStr: string): {
  name: "recent" | "helpful" | "updated" | "funny";
  enumValue: EUserReviewsAppReviewsFilter;
} {
  switch (filterStr.toLowerCase()) {
    case "helpful":
      return { name: "helpful", enumValue: EUserReviewsAppReviewsFilter.Helpful };
    case "updated":
      return { name: "updated", enumValue: EUserReviewsAppReviewsFilter.Updated };
    case "funny":
      return { name: "funny", enumValue: EUserReviewsAppReviewsFilter.Funny };
    case "recent":
      return { name: "recent", enumValue: EUserReviewsAppReviewsFilter.Recent };
    default:
      throw new Error(`Invalid --filter '${filterStr}'. Choose recent, helpful, updated, or funny.`);
  }
}

function parseReviewType(typeStr: string): {
  name: "all" | "positive" | "negative";
  enumValue: EUserReviewsReviewType;
} {
  switch (typeStr.toLowerCase()) {
    case "positive":
      return { name: "positive", enumValue: EUserReviewsReviewType.Positive };
    case "negative":
      return { name: "negative", enumValue: EUserReviewsReviewType.Negative };
    case "all":
      return { name: "all", enumValue: EUserReviewsReviewType.All };
    default:
      throw new Error(`Invalid --review-type '${typeStr}'. Choose all, positive, or negative.`);
  }
}

function parsePurchaseType(typeStr: string): {
  name: "all" | "steam" | "non_steam";
  enumValue: EUserReviewsPurchaseType;
} {
  switch (typeStr.toLowerCase()) {
    case "steam":
      return { name: "steam", enumValue: EUserReviewsPurchaseType.Steam };
    case "non_steam":
      return { name: "non_steam", enumValue: EUserReviewsPurchaseType.NonSteamPurchase };
    case "all":
      return { name: "all", enumValue: EUserReviewsPurchaseType.All };
    default:
      throw new Error(`Invalid --purchase-type '${typeStr}'. Choose all, steam, or non_steam.`);
  }
}

export function parsePositiveInt(raw: string | undefined, label: string): number {
  if (!raw || !/^\d+$/.test(raw)) {
    throw new Error(`A valid numeric ${label} is required.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`A valid positive integer ${label} is required.`);
  }
  return value;
}

export function parseNonNegativeInt(raw: string | undefined, label: string): number {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new Error(`A valid non-negative integer ${label} is required (got '${raw ?? ""}').`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`A valid non-negative integer ${label} is required (got '${raw}').`);
  }
  return value;
}

export interface FetchCommandOptions {
  appid: number;
  dbPath: string;
  limit: number;
  filter: "recent" | "helpful" | "updated" | "funny";
  languages: string[];
  reviewType: "all" | "positive" | "negative";
  purchaseType: "all" | "steam" | "non_steam";
  delayMs: number;
  apiKey?: string;
  refresh: boolean;
  fresh: boolean;
  signal?: AbortSignal;
  client?: SteamReviewsClient;
}

export interface FetchCommandSummary {
  pagesFetched: number;
  inserted: number;
  updated: number;
  unchanged: number;
  totalInDbForApp: number;
  interrupted: boolean;
  stoppedEarlyOnRefresh: boolean;
  alreadyCompleted: boolean;
}

export async function runFetch(
  options: FetchCommandOptions
): Promise<FetchCommandSummary> {
  if (options.refresh && options.fresh) {
    throw new Error("Cannot combine --refresh and --fresh in the same run.");
  }

  const filterInfo = parseFilter(options.filter);
  const reviewTypeInfo = parseReviewType(options.reviewType);
  const purchaseTypeInfo = parsePurchaseType(options.purchaseType);

  if (options.refresh && filterInfo.name !== "recent" && filterInfo.name !== "updated") {
    throw new Error(
      `--refresh is only supported with chronological filters ('recent' or 'updated'), got '${filterInfo.name}'.`
    );
  }

  const queryKey: ScrapeQueryKey = {
    filter: filterInfo.name,
    languages: options.languages,
    reviewType: reviewTypeInfo.name,
    purchaseType: purchaseTypeInfo.name,
  };

  using db = new ReviewsDatabase(options.dbPath);
  const existingState = db.getScrapeState(options.appid, queryKey);

  let initialCursor = "*";
  let resumed = false;
  let resumedRefresh = false;

  if (options.fresh) {
    db.resetScrapeState(options.appid, queryKey);
  } else if (options.refresh) {
    if (existingState?.refresh_cursor) {
      initialCursor = existingState.refresh_cursor;
      resumedRefresh = true;
    }
  } else if (existingState) {
    if (existingState.status === "completed") {
      const totalInDb = db.countReviews(options.appid);
      console.log(
        `Scrape for App ID ${options.appid} (${filterInfo.name}, ${options.languages.join(",")}) is already marked completed (${totalInDb} reviews in DB).`
      );
      console.log(
        "Use --refresh to fetch newest reviews, or --fresh to restart from page 1."
      );
      return {
        pagesFetched: 0,
        inserted: 0,
        updated: 0,
        unchanged: 0,
        totalInDbForApp: totalInDb,
        interrupted: false,
        stoppedEarlyOnRefresh: false,
        alreadyCompleted: true,
      };
    }

    if (existingState.status === "in_progress" && existingState.next_cursor) {
      initialCursor = existingState.next_cursor;
      resumed = true;
    }
  }

  const modeLabel = options.refresh
    ? resumedRefresh
      ? "Refresh (resuming interrupted refresh)"
      : "Refresh (newest first)"
    : resumed
      ? `Resume (after ${existingState?.pages_fetched ?? 0} saved pages)`
      : options.fresh
        ? "Fresh restart"
        : "Full ingest";

  console.log("Starting Steam reviews SQLite ingestion:");
  console.log(`  App ID:        ${options.appid}`);
  console.log(`  Database:      ${options.dbPath}`);
  console.log(`  Mode:          ${modeLabel}`);
  console.log(
    `  Target limit:  ${options.limit === 0 ? "Unlimited (all reviews)" : options.limit}`
  );
  console.log(`  Filter:        ${filterInfo.name}`);
  console.log(`  Language:      ${options.languages.join(", ")}`);
  console.log(`  Request delay: ${options.delayMs}ms`);
  console.log("--------------------------------------------------");

  const client = options.client ?? new SteamReviewsClient(options.apiKey);
  const startTime = performance.now();

  let pagesFetched = 0;
  let totalInserted = 0;
  let totalUpdated = 0;
  let totalUnchanged = 0;
  let totalYieldedThisRun = 0;
  let stoppedEarlyOnRefresh = false;
  let sawTerminalCursor = false;
  let lastTotalMatching: number | undefined;
  let lastQuerySummary: QuerySummary | undefined;

  for await (const page of client.iteratePages({
    appid: options.appid,
    limit: options.limit,
    delayMs: options.delayMs,
    initialCursor,
    filter: filterInfo.enumValue,
    languages: options.languages,
    review_type: reviewTypeInfo.enumValue,
    purchase_type: purchaseTypeInfo.enumValue,
    signal: options.signal,
  })) {
    pagesFetched++;
    totalYieldedThisRun += page.reviews.length;
    lastTotalMatching = page.totalMatching ?? lastTotalMatching;
    lastQuerySummary = page.querySummary ?? lastQuerySummary;

    const isLastPageFromApi = !page.nextCursor || page.nextCursor === page.cursor;
    if (isLastPageFromApi) {
      sawTerminalCursor = true;
    }

    const batchResult = options.refresh
      ? db.saveRefreshPage({
          appid: options.appid,
          queryKey,
          records: page.reviews,
          refreshCursor: isLastPageFromApi ? undefined : page.nextCursor,
          querySummary: page.querySummary,
          totalMatching: page.totalMatching,
        })
      : db.savePage({
          appid: options.appid,
          queryKey,
          records: page.reviews,
          nextCursor: isLastPageFromApi ? undefined : page.nextCursor,
          status: isLastPageFromApi ? "completed" : "in_progress",
          querySummary: page.querySummary,
          totalMatching: page.totalMatching,
        });

    totalInserted += batchResult.inserted;
    totalUpdated += batchResult.updated;
    totalUnchanged += batchResult.unchanged;

    const totalInfo =
      page.totalMatching !== undefined ? ` / ~${page.totalMatching}` : "";
    console.log(
      `[Page ${page.pageNumber}] Fetched ${page.fetchedCount} (+${batchResult.inserted} new, ~${batchResult.updated} updated, =${batchResult.unchanged} existing | DB total: ${db.countReviews(options.appid)}${totalInfo})`
    );

    if (options.refresh && page.reviews.length > 0) {
      const reachedSeenBoundary =
        filterInfo.name === "recent"
          ? batchResult.inserted === 0
          : batchResult.inserted === 0 && batchResult.updatedTimestampCount === 0;

      if (reachedSeenBoundary) {
        db.clearRefreshCursor(options.appid, queryKey);
        stoppedEarlyOnRefresh = true;
        console.log("Reached already-stored reviews; stopping refresh early.");
        break;
      }
    }
  }

  const interrupted = Boolean(options.signal?.aborted);
  const hitLimitBeforeEnd =
    options.limit > 0 && totalYieldedThisRun >= options.limit && !sawTerminalCursor;

  if (options.refresh) {
    if (!interrupted && !hitLimitBeforeEnd && !stoppedEarlyOnRefresh) {
      db.clearRefreshCursor(options.appid, queryKey);
    }
  } else if (!interrupted && !hitLimitBeforeEnd) {
    const totalStoredForQuery = db.countReviewsForQuery(options.appid, queryKey);
    const suspectedStaleCursor =
      resumed &&
      pagesFetched === 0 &&
      existingState?.total_matching !== null &&
      existingState?.total_matching !== undefined &&
      totalStoredForQuery < existingState.total_matching;

    if (suspectedStaleCursor) {
      console.warn(
        `Warning: Resumed cursor returned 0 reviews while DB has ${totalStoredForQuery} / ~${existingState.total_matching} matching this query. The saved cursor may have expired; leaving state as in_progress. Re-run with --fresh to restart safely.`
      );
    } else {
      db.markScrapeCompleted(
        options.appid,
        queryKey,
        lastTotalMatching,
        lastQuerySummary
      );
    }
  }

  const totalInDbForApp = db.countReviews(options.appid);
  const elapsedSeconds = ((performance.now() - startTime) / 1000).toFixed(2);

  console.log("--------------------------------------------------");
  if (interrupted) {
    console.log(`Paused cleanly after ${elapsedSeconds}s (progress saved in SQLite).`);
    console.log(`Re-run the same command to resume from the last committed page.`);
  } else {
    console.log(`Completed in ${elapsedSeconds}s.`);
  }
  console.log(
    `Run summary:   +${totalInserted} new, ~${totalUpdated} updated, =${totalUnchanged} unchanged`
  );
  console.log(`Total in DB:   ${totalInDbForApp} reviews for App ID ${options.appid}`);
  console.log(`Database file: ${options.dbPath}`);

  return {
    pagesFetched,
    inserted: totalInserted,
    updated: totalUpdated,
    unchanged: totalUnchanged,
    totalInDbForApp,
    interrupted,
    stoppedEarlyOnRefresh,
    alreadyCompleted: false,
  };
}

export interface ExportCommandOptions {
  dbPath: string;
  outputPath: string;
  format: "ndjson" | "json";
  overwrite?: boolean;
  appid?: number;
  language?: string;
  reviewType?: "all" | "positive" | "negative";
  limit?: number;
}

function openSourceDatabase(dbPath: string): ReviewsDatabase {
  if (!statSync(dbPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Source database file not found: ${dbPath}`);
  }
  return new ReviewsDatabase(dbPath, { create: false });
}

function serializeExportRecord(appid: number, rawJson: string, includeAppId: boolean): string {
  if (!includeAppId) {
    return rawJson;
  }
  const parsed = JSON.parse(rawJson) as Record<string, unknown>;
  return JSON.stringify({ ...parsed, appid });
}

export async function runExport(
  options: ExportCommandOptions
): Promise<{ exportedCount: number; outputPath: string }> {
  const resolvedDbPath = resolve(options.dbPath);
  const resolvedOutputPath = resolve(options.outputPath);
  using db = openSourceDatabase(resolvedDbPath);

  const dbRealPath = await realpath(resolvedDbPath);
  const outputDir = await realpath(dirname(resolvedOutputPath));
  const outputPath = join(outputDir, basename(resolvedOutputPath));
  const protectedPaths = [resolvedDbPath, dbRealPath].flatMap((path) =>
    ["", "-wal", "-shm", "-journal"].map((suffix) => path + suffix)
  );
  if (protectedPaths.includes(outputPath) || protectedPaths.includes(resolvedOutputPath)) {
    throw new Error(`Export output path (${resolvedOutputPath}) must not overwrite the SQLite database file.`);
  }

  const outputExistsError = () => new Error(`Output file already exists: ${resolvedOutputPath}. Pass --overwrite to replace it.`);
  if (!options.overwrite && lstatSync(outputPath, { throwIfNoEntry: false })) {
    throw outputExistsError();
  }

  // Keep single-app exports as untouched raw Steam JSON; attach appid on all-app exports
  // so multi-app dumps identify each review's game and can round-trip on import.
  const includeAppId = options.appid === undefined;
  let exportedCount = 0;

  const tempDir = await mkdtemp(join(outputDir, ".steam-reviews-export-"));
  const tempPath = join(tempDir, "data");
  try {
    const writer = Bun.file(tempPath).writer();
    try {
      if (options.format === "json") {
        writer.write("[\n");
      }

      for (const row of db.iterateExportRecords({
        appid: options.appid,
        language: options.language,
        reviewType: options.reviewType,
        limit: options.limit,
      })) {
        const payload = serializeExportRecord(row.appid, row.rawJson, includeAppId);
        if (options.format === "ndjson") {
          writer.write(`${payload}\n`);
        } else {
          if (exportedCount > 0) {
            writer.write(",\n");
          }
          writer.write(`  ${payload}`);
        }
        exportedCount++;
      }

      if (options.format === "json") {
        writer.write(exportedCount > 0 ? "\n]\n" : "]\n");
      }
    } finally {
      await writer.end();
    }

    if (options.overwrite) {
      await rename(tempPath, outputPath);
    } else {
      try {
        // A concurrent export can create the target after the preflight check.
        await link(tempPath, outputPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          throw outputExistsError();
        }
        throw error;
      }
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }

  console.log(
    `Exported ${exportedCount} reviews (${options.format}) to ${options.outputPath}`
  );
  return { exportedCount, outputPath: options.outputPath };
}

export interface ImportCommandOptions {
  dbPath: string;
  inputPath: string;
  appid?: number;
}

export interface ImportCommandSummary {
  totalParsed: number;
  inserted: number;
  updated: number;
  unchanged: number;
  skipped: number;
}

function extractRowAppId(raw: Record<string, unknown>): number | undefined {
  const value = raw.appid;
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return undefined;
}

export async function runImport(
  options: ImportCommandOptions
): Promise<ImportCommandSummary> {
  const file = Bun.file(options.inputPath);
  if (!(await file.exists())) {
    throw new Error(`Input file not found: ${options.inputPath}`);
  }

  using db = new ReviewsDatabase(options.dbPath);
  const inferredAppId = inferAppIdFromPath(options.inputPath);

  let totalParsed = 0;
  let inserted = 0;
  let updated = 0;
  let unchanged = 0;
  let skipped = 0;
  const batchesByApp = new Map<number, ReviewRecord[]>();
  let bufferedCount = 0;

  const flushBatches = () => {
    if (bufferedCount === 0) return;
    for (const [appid, records] of batchesByApp) {
      if (records.length === 0) continue;
      const res = db.upsertBatch(appid, records);
      inserted += res.inserted;
      updated += res.updated;
      unchanged += res.unchanged;
    }
    batchesByApp.clear();
    bufferedCount = 0;
  };

  const pushRawItem = (item: unknown) => {
    const record = parseReviewRecord(item);
    if (!record) {
      skipped++;
      return;
    }

    const embeddedAppId = extractRowAppId(record.raw);
    if (Object.hasOwn(record.raw, "appid") && embeddedAppId === undefined) {
      throw new Error(`Invalid embedded App ID for review ${record.recommendationid}.`);
    }
    if (options.appid !== undefined && embeddedAppId !== undefined && options.appid !== embeddedAppId) {
      throw new Error(
        `--appid ${options.appid} conflicts with embedded App ID ${embeddedAppId} for review ${record.recommendationid}.`
      );
    }
    const rowAppId = embeddedAppId ?? options.appid ?? inferredAppId;
    if (rowAppId === undefined) {
      throw new Error(
        `Missing appid for review ${record.recommendationid}. Pass --appid <number> or use a reviews-<appid>.<ext> filename.`
      );
    }

    totalParsed++;
    let list = batchesByApp.get(rowAppId);
    if (!list) {
      list = [];
      batchesByApp.set(rowAppId, list);
    }
    list.push(record);
    bufferedCount++;

    if (bufferedCount >= IMPORT_BATCH_SIZE) {
      flushBatches();
    }
  };

  const startTime = performance.now();
  const isJsonArrayFile = options.inputPath.toLowerCase().endsWith(".json");

  if (isJsonArrayFile) {
    const parsed: unknown = await file.json();
    if (!Array.isArray(parsed)) {
      throw new Error("Expected a JSON array when importing a .json file.");
    }
    for (const item of parsed) {
      pushRawItem(item);
    }
  } else {
    const decoder = new TextDecoder();
    let carry = "";

    for await (const chunk of file.stream()) {
      carry += decoder.decode(chunk, { stream: true });
      const lines = carry.split("\n");
      carry = lines.pop() ?? "";

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;

        let parsedLine: unknown;
        try {
          parsedLine = JSON.parse(line);
        } catch {
          skipped++;
          continue;
        }
        pushRawItem(parsedLine);
      }
    }

    const tail = (carry + decoder.decode()).trim();
    if (tail) {
      let parsedTail: unknown;
      let parseOk = true;
      try {
        parsedTail = JSON.parse(tail);
      } catch {
        skipped++;
        parseOk = false;
      }
      if (parseOk) {
        pushRawItem(parsedTail);
      }
    }
  }

  flushBatches();

  const elapsedSeconds = ((performance.now() - startTime) / 1000).toFixed(2);
  const targetLabel =
    options.appid !== undefined ? `App ID ${options.appid}` : "embedded or filename App IDs";
  console.log(
    `Imported ${totalParsed} reviews (${targetLabel}) into ${options.dbPath} in ${elapsedSeconds}s (+${inserted} new, ~${updated} updated, =${unchanged} existing, ${skipped} skipped)`
  );

  return { totalParsed, inserted, updated, unchanged, skipped };
}

export function formatEpochDate(epoch: number | null): string {
  if (epoch === null) return "-";
  const date = new Date(epoch * 1000);
  return Number.isNaN(date.getTime()) ? "-" : date.toISOString().slice(0, 10);
}

export function runStats(options: { dbPath: string; appid?: number }): void {
  using db = openSourceDatabase(options.dbPath);
  const stats = db.getAppStats(options.appid);
  const states = db.listScrapeStates(options.appid);

  console.log(`Database: ${options.dbPath}`);
  console.log("--------------------------------------------------");

  if (stats.length === 0) {
    console.log("No reviews stored yet.");
  } else {
    console.log("Stored Apps:");
    for (const app of stats) {
      const positivePct =
        app.total_reviews > 0
          ? ((app.positive_reviews / app.total_reviews) * 100).toFixed(1)
          : "0.0";
      console.log(
        `  App ${app.appid}: ${app.total_reviews} reviews (${app.positive_reviews} pos / ${app.negative_reviews} neg, ${positivePct}% positive, ${app.languages_count} languages, ${formatEpochDate(app.earliest_created)} .. ${formatEpochDate(app.latest_created)})`
      );
    }
  }

  if (states.length > 0) {
    console.log("\nScrape States:");
    for (const state of states) {
      const totalInfo =
        state.total_matching !== null ? ` / ~${state.total_matching}` : "";
      const refreshPending = state.refresh_cursor ? " [refresh_pending]" : "";
      console.log(
        `  App ${state.appid} [${state.status}]${refreshPending} filter=${state.filter} lang=${state.languages} type=${state.review_type} purchase=${state.purchase_type} pages=${state.pages_fetched}${totalInfo} updated=${formatEpochDate(state.updated_at)}`
      );
    }
  }
}

const sharedOptions = {
  appid: { type: "string", short: "a" },
  db: { type: "string", default: DEFAULT_DB_FILE },
  help: { type: "boolean", short: "h" },
} as const;

function parseCommandArgs<const Options extends NonNullable<ParseArgsConfig["options"]>>(
  args: string[],
  options: Options,
) {
  const parsed = parseArgs({ args, options, allowPositionals: true, tokens: true });
  const seenOptions = new Set<string>();
  for (const token of parsed.tokens) {
    if (token.kind !== "option") continue;
    if (seenOptions.has(token.name)) {
      throw new Error(`Pass --${token.name} only once.`);
    }
    if (token.value !== undefined && token.value.trim() === "") {
      throw new Error(`--${token.name} requires a non-empty value.`);
    }
    seenOptions.add(token.name);
  }
  return parsed;
}

function rejectPositionals(command: Command, positionals: string[]): void {
  if (positionals.length === 0) return;
  const hint = command === "export" || command === "stats" ? " Use --appid <number> to select an app." : "";
  throw new Error(`Unexpected argument '${positionals[0]}' for '${command}'.${hint}`);
}

async function handleFetchCli(args: string[]): Promise<void> {
  const { values, positionals } = parseCommandArgs(args, {
    ...sharedOptions,
    limit: { type: "string", short: "l", default: "0" },
    filter: { type: "string", short: "f", default: "recent" },
    language: { type: "string", default: "all" },
    "review-type": { type: "string", default: "all" },
    "purchase-type": { type: "string", default: "all" },
    delay: { type: "string", short: "d", default: String(DEFAULT_DELAY_MS) },
    "api-key": { type: "string", short: "k" },
    refresh: { type: "boolean", default: false },
    fresh: { type: "boolean", default: false },
  });

  if (values.help) {
    printUsage("fetch");
    return;
  }

  rejectPositionals("fetch", positionals.slice(1));
  if (values.appid !== undefined && positionals.length > 0) {
    throw new Error("Pass the Steam App ID either as a positional argument or with --appid.");
  }
  const appid = parsePositiveInt(values.appid ?? positionals[0], "Steam App ID");
  const limit = parseNonNegativeInt(values.limit, "--limit");
  const delayMs = parseNonNegativeInt(values.delay, "--delay");
  const dbPath = resolve(process.cwd(), values.db ?? DEFAULT_DB_FILE);
  const filterInfo = parseFilter(values.filter);
  const reviewTypeInfo = parseReviewType(values["review-type"]);
  const purchaseTypeInfo = parsePurchaseType(values["purchase-type"]);
  const languages = values.language ? [values.language] : ["all"];
  const apiKey = values["api-key"] ?? process.env.STEAM_API_KEY;

  const controller = new AbortController();
  let sigCount = 0;
  const onSignal = () => {
    sigCount++;
    if (sigCount === 1) {
      console.log(
        "\nInterrupt received — finishing current page and closing SQLite cleanly..."
      );
      controller.abort();
    } else {
      process.exit(130);
    }
  };

  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    await runFetch({
      appid,
      dbPath,
      limit,
      filter: filterInfo.name,
      languages,
      reviewType: reviewTypeInfo.name,
      purchaseType: purchaseTypeInfo.name,
      delayMs,
      apiKey,
      refresh: values.refresh ?? false,
      fresh: values.fresh ?? false,
      signal: controller.signal,
    });
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

async function handleExportCli(args: string[]): Promise<void> {
  const { values, positionals } = parseCommandArgs(args, {
    ...sharedOptions,
    format: { type: "string" },
    output: { type: "string", short: "o" },
    overwrite: { type: "boolean" },
    language: { type: "string", default: "all" },
    "review-type": { type: "string", default: "all" },
    limit: { type: "string", short: "l", default: "0" },
  });

  if (values.help) {
    printUsage("export");
    return;
  }

  rejectPositionals("export", positionals);
  const dbPath = resolve(process.cwd(), values.db ?? DEFAULT_DB_FILE);
  const appid = values.appid
    ? parsePositiveInt(values.appid, "Steam App ID")
    : undefined;
  const extension = values.output ? extname(values.output).toLowerCase() : "";
  const inferredFormat = extension === ".json" ? "json" : extension === ".ndjson" ? "ndjson" : undefined;
  const format = values.format ?? inferredFormat ?? "ndjson";
  if (format !== "json" && format !== "ndjson") {
    throw new Error(`Invalid --format '${format}'. Choose ndjson or json.`);
  }
  if (inferredFormat !== undefined && inferredFormat !== format) {
    throw new Error(`--format ${format} conflicts with the ${extension} output extension.`);
  }
  const reviewTypeInfo = parseReviewType(values["review-type"]);
  const limit = parseNonNegativeInt(values.limit, "--limit");

  const defaultName =
    appid !== undefined ? `reviews-${appid}.${format}` : `reviews.${format}`;
  const outputPath = resolve(process.cwd(), values.output ?? defaultName);

  await runExport({
    dbPath,
    outputPath,
    format,
    overwrite: values.overwrite,
    appid,
    language: values.language,
    reviewType: reviewTypeInfo.name,
    limit,
  });
}

async function handleImportCli(args: string[]): Promise<void> {
  const { values, positionals } = parseCommandArgs(args, sharedOptions);

  if (values.help) {
    printUsage("import");
    return;
  }

  rejectPositionals("import", positionals.slice(1));
  const rawFile = positionals[0];
  if (!rawFile) {
    throw new Error("Input file path is required for 'import'.");
  }

  const inputPath = resolve(process.cwd(), rawFile);
  const appid = values.appid
    ? parsePositiveInt(values.appid, "Steam App ID")
    : undefined;

  const dbPath = resolve(process.cwd(), values.db ?? DEFAULT_DB_FILE);
  await runImport({ dbPath, inputPath, appid });
}

function handleStatsCli(args: string[]): void {
  const { values, positionals } = parseCommandArgs(args, sharedOptions);

  if (values.help) {
    printUsage("stats");
    return;
  }

  rejectPositionals("stats", positionals);
  const dbPath = resolve(process.cwd(), values.db ?? DEFAULT_DB_FILE);
  const appid = values.appid
    ? parsePositiveInt(values.appid, "Steam App ID")
    : undefined;

  runStats({ dbPath, appid });
}

async function main(): Promise<void> {
  const argv = Bun.argv.slice(2);
  const firstArg = argv[0];

  if (firstArg === undefined || firstArg === "-h" || firstArg === "--help") {
    printUsage();
    return;
  }

  try {
    if (firstArg === "help") {
      const [command, ...extra] = argv.slice(1);
      if (command !== undefined && !isCommand(command)) {
        throw new Error(`Unknown command '${command}'.`);
      }
      if (extra.length > 0) {
        throw new Error(`Unexpected argument '${extra[0]}' for 'help'.`);
      }
      printUsage(command);
      return;
    }

    switch (firstArg) {
      case "fetch":
        await handleFetchCli(argv.slice(1));
        break;
      case "export":
        await handleExportCli(argv.slice(1));
        break;
      case "import":
        await handleImportCli(argv.slice(1));
        break;
      case "stats":
        handleStatsCli(argv.slice(1));
        break;
      default:
        if (!/^\d+$/.test(firstArg) && !firstArg.startsWith("-")) {
          throw new Error(`Unknown command '${firstArg}'. Run 'bun run start --help' for usage.`);
        }
        await handleFetchCli(argv);
        break;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Error: ${message}`);
    process.exit(1);
  }
}

if (import.meta.main) {
  main();
}
