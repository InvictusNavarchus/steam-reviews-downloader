import type { ReviewPage, SteamReviewsClient } from "../client.ts";
import type {
  ReviewsDatabase,
  ScrapeQueryKey,
  ScrapeState,
  UpsertBatchResult,
} from "../db.ts";
import type { PurchaseType, ReviewFilter, ReviewType } from "../filters.ts";
import type { QuerySummary } from "../review-schema.ts";

export interface FetchCommandOptions {
  appid: number;
  dbPath: string;
  limit: number;
  filter: ReviewFilter;
  languages: string[];
  reviewType: ReviewType;
  purchaseType: PurchaseType;
  delayMs: number;
  apiKey?: string;
  refresh: boolean;
  fresh: boolean;
  exportPath?: string;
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

export type FetchMode =
  | { kind: "full" | "fresh" | "refresh" | "completed"; initialCursor: "*" }
  | { kind: "resume"; initialCursor: string; savedPages: number }
  | { kind: "resume-refresh"; initialCursor: string };

export interface FetchPlan {
  mode: FetchMode;
  queryKey: ScrapeQueryKey;
  savedEstimate?: number;
  trackStored: boolean;
}

export interface FetchRun {
  readonly pagesFetched: number;
  readonly inserted: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly totalYielded: number;
  readonly stoppedEarlyOnRefresh: boolean;
  readonly sawTerminalCursor: boolean;
  readonly lastTotalMatching?: number;
  readonly lastQuerySummary?: QuerySummary;
}

export function validateFetchOptions(options: FetchCommandOptions): void {
  if (options.refresh && options.fresh) {
    throw new Error("Cannot combine --refresh and --fresh in the same run.");
  }

  if (
    options.refresh &&
    options.filter !== "recent" &&
    options.filter !== "updated"
  ) {
    throw new Error(
      `--refresh is only supported with chronological filters ('recent' or 'updated'), got '${options.filter}'.`,
    );
  }
}

function selectFetchMode(
  options: FetchCommandOptions,
  existingState: ScrapeState | null,
): FetchMode {
  if (options.fresh) return { kind: "fresh", initialCursor: "*" };
  if (options.refresh) {
    if (existingState?.refresh_cursor) {
      return {
        kind: "resume-refresh",
        initialCursor: existingState.refresh_cursor,
      };
    }
    return { kind: "refresh", initialCursor: "*" };
  }
  if (existingState?.status === "completed") {
    return { kind: "completed", initialCursor: "*" };
  }
  if (existingState?.status === "in_progress" && existingState.next_cursor) {
    return {
      kind: "resume",
      initialCursor: existingState.next_cursor,
      savedPages: existingState.pages_fetched,
    };
  }
  return { kind: "full", initialCursor: "*" };
}

export function prepareFetch(
  db: ReviewsDatabase,
  options: FetchCommandOptions,
): FetchPlan {
  const queryKey: ScrapeQueryKey = {
    filter: options.filter,
    languages: options.languages,
    reviewType: options.reviewType,
    purchaseType: options.purchaseType,
  };
  const existingState = db.getScrapeState(options.appid, queryKey);
  const mode = selectFetchMode(options, existingState);
  if (options.fresh) db.resetScrapeState(options.appid, queryKey);

  return {
    mode,
    queryKey,
    savedEstimate: existingState?.total_matching ?? undefined,
    trackStored: !options.refresh && !options.fresh && options.limit === 0,
  };
}

export function createFetchRun(): FetchRun {
  return {
    pagesFetched: 0,
    inserted: 0,
    updated: 0,
    unchanged: 0,
    totalYielded: 0,
    stoppedEarlyOnRefresh: false,
    sawTerminalCursor: false,
  };
}

export function persistPage(
  db: ReviewsDatabase,
  options: FetchCommandOptions,
  plan: FetchPlan,
  page: ReviewPage,
  isLastPageFromApi: boolean,
): UpsertBatchResult {
  const common = {
    appid: options.appid,
    queryKey: plan.queryKey,
    records: page.reviews,
    querySummary: page.querySummary,
    totalMatching: page.totalMatching,
  };
  const nextCursor = isLastPageFromApi ? undefined : page.nextCursor;

  return options.refresh
    ? db.saveRefreshPage({ ...common, refreshCursor: nextCursor })
    : db.savePage({
        ...common,
        nextCursor,
        status: isLastPageFromApi ? "completed" : "in_progress",
      });
}

export function recordPage(
  run: FetchRun,
  page: ReviewPage,
  batch: UpsertBatchResult,
  isLastPageFromApi: boolean,
): FetchRun {
  return {
    ...run,
    pagesFetched: run.pagesFetched + 1,
    inserted: run.inserted + batch.inserted,
    updated: run.updated + batch.updated,
    unchanged: run.unchanged + batch.unchanged,
    totalYielded: run.totalYielded + page.reviews.length,
    sawTerminalCursor: run.sawTerminalCursor || isLastPageFromApi,
    lastTotalMatching: page.totalMatching ?? run.lastTotalMatching,
    lastQuerySummary: page.querySummary ?? run.lastQuerySummary,
  };
}

export function shouldStopRefresh(
  options: FetchCommandOptions,
  page: ReviewPage,
  batch: UpsertBatchResult,
): boolean {
  return (
    options.refresh &&
    page.reviews.length > 0 &&
    batch.inserted === 0 &&
    (options.filter === "recent" || batch.updatedTimestampCount === 0)
  );
}

export function finalizeFetch(
  db: ReviewsDatabase,
  options: FetchCommandOptions,
  plan: FetchPlan,
  run: FetchRun,
  interrupted: boolean,
): void {
  const hitLimitBeforeEnd =
    options.limit > 0 &&
    run.totalYielded >= options.limit &&
    !run.sawTerminalCursor;
  if (interrupted || hitLimitBeforeEnd) return;

  if (options.refresh) {
    if (!run.stoppedEarlyOnRefresh)
      db.clearRefreshCursor(options.appid, plan.queryKey);
    return;
  }

  const totalStoredForQuery = db.countReviewsForQuery(
    options.appid,
    plan.queryKey,
  );
  const suspectedStaleCursor =
    plan.mode.kind === "resume" &&
    run.pagesFetched === 0 &&
    plan.savedEstimate !== undefined &&
    totalStoredForQuery < plan.savedEstimate;

  if (suspectedStaleCursor) {
    console.warn(
      `Warning: Resumed cursor returned 0 reviews while DB has ${totalStoredForQuery} / ~${plan.savedEstimate} matching this query. The saved cursor may have expired; leaving state as in_progress. Re-run with --fresh to restart safely.`,
    );
    return;
  }

  db.markScrapeCompleted(
    options.appid,
    plan.queryKey,
    run.lastTotalMatching,
    run.lastQuerySummary,
  );
}

export function summarizeFetch(
  run: FetchRun,
  totalInDbForApp: number,
  interrupted: boolean,
  alreadyCompleted = false,
): FetchCommandSummary {
  return {
    pagesFetched: run.pagesFetched,
    inserted: run.inserted,
    updated: run.updated,
    unchanged: run.unchanged,
    totalInDbForApp,
    interrupted,
    stoppedEarlyOnRefresh: run.stoppedEarlyOnRefresh,
    alreadyCompleted,
  };
}
