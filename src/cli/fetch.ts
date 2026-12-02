import { resolve } from "node:path";
import type { CAC } from "cac";
import { fetchAppName } from "../app-metadata.ts";
import { DEFAULT_DELAY_MS, SteamReviewsClient } from "../client.ts";
import { ReviewsDatabase, type ScrapeQueryKey } from "../db.ts";
import { EUserReviewsAppReviewsFilter, EUserReviewsPurchaseType } from "../enums.ts";
import type { QuerySummary } from "../types.ts";
import {
  type DatabaseOptions,
  parseAppId,
  parseNonNegativeInt,
  parseReviewType,
  readTextOption,
} from "./args.ts";

interface FetchCliOptions extends DatabaseOptions {
  limit: unknown;
  filter: unknown;
  language: unknown;
  reviewType: unknown;
  purchaseType: unknown;
  delay: unknown;
  apiKey?: unknown;
  refresh?: boolean;
  fresh?: boolean;
}

export function registerFetchCommand(cli: CAC): void {
  cli.command("fetch [appid]", "Fetch or resume reviews")
    .usage("fetch [appid] [options]")
    .option("-l, --limit <number>", "Max reviews to fetch this run (0 = unlimited)", { default: 0 })
    .option("-f, --filter <type>", "Sort filter: recent, helpful, updated, funny", { default: "recent" })
    .option("--language <lang>", "Language code (e.g. english, schinese) or 'all'", { default: "all" })
    .option("--review-type <type>", "Review type: all, positive, negative", { default: "all" })
    .option("--purchase-type <type>", "Purchase type: all, steam, non_steam", { default: "all" })
    .option("--refresh", "Pull new or edited reviews (recent or updated only) or resume a pending refresh")
    .option("--fresh", "Restart from page 1 while keeping stored reviews")
    .option("-d, --delay <ms>", "Delay between requests in ms", { default: DEFAULT_DELAY_MS })
    .option("-k, --api-key <key>", "Steam API key (defaults to STEAM_API_KEY)")
    .example("bun run start fetch 3263320")
    .example("bun run start fetch --appid 3263320 --refresh")
    .action(handleFetchCli);
}

async function handleFetchCli(positionalAppid: string | undefined, values: FetchCliOptions): Promise<void> {
  if (values.appid !== undefined && positionalAppid !== undefined) {
    throw new Error("Pass the Steam App ID either as a positional argument or with --appid.");
  }
  const appid = parseAppId(values.appid ?? positionalAppid);
  const limit = parseNonNegativeInt(values.limit, "--limit");
  const delayMs = parseNonNegativeInt(values.delay, "--delay");
  const dbPath = resolve(readTextOption(values.db, "--db"));
  const filterInfo = parseFilter(readTextOption(values.filter, "--filter"));
  const reviewTypeInfo = parseReviewType(readTextOption(values.reviewType, "--review-type"));
  const purchaseTypeInfo = parsePurchaseType(readTextOption(values.purchaseType, "--purchase-type"));
  const languages = [readTextOption(values.language, "--language")];
  const apiKey = values.apiKey === undefined
    ? process.env.STEAM_API_KEY
    : readTextOption(values.apiKey, "--api-key");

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
  let needsAppName = db.getAppName(options.appid) === null;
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

    if (needsAppName && page.reviews.length > 0 && !options.signal?.aborted) {
      needsAppName = false;
      const name = await fetchAppName(options.appid, options.signal);
      if (name !== null) db.saveAppName(options.appid, name);
    }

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
