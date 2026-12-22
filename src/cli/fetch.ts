import { resolve } from "node:path";
import type { CAC } from "cac";
import { fetchAppName, formatAppName } from "../app-metadata.ts";
import { DEFAULT_DELAY_MS, SteamReviewsClient } from "../client.ts";
import { ReviewsDatabase } from "../db.ts";
import {
  type DatabaseOptions,
  parseAppId,
  parseNonNegativeInt,
  parsePurchaseType,
  parseReviewFilter,
  parseReviewType,
  readBooleanFlag,
  readTextOption,
} from "./args.ts";
import { defaultExportPath, runExport } from "./export.ts";
import {
  calculateProgress,
  createProgressState,
  formatFetchHeader,
  formatFetchSummary,
} from "./fetch-progress.ts";
import {
  createFetchRun,
  type FetchCommandOptions,
  type FetchCommandSummary,
  finalizeFetch,
  persistPage,
  prepareFetch,
  recordPage,
  shouldStopRefresh,
  summarizeFetch,
  validateFetchOptions,
} from "./fetch-state.ts";

export type {
  FetchCommandOptions,
  FetchCommandSummary,
} from "./fetch-state.ts";

interface FetchCliOptions extends DatabaseOptions {
  limit: unknown;
  filter: unknown;
  language: unknown;
  reviewType: unknown;
  purchaseType: unknown;
  delay: unknown;
  apiKey?: unknown;
  refresh?: unknown;
  fresh?: unknown;
  export?: unknown;
}

export function registerFetchCommand(cli: CAC): void {
  cli
    .command("fetch [appid]", "Fetch or resume reviews")
    .usage("fetch [appid] [options]")
    .option(
      "-l, --limit <number>",
      "Max reviews to fetch this run (0 = unlimited)",
      { default: 0 },
    )
    .option(
      "-f, --filter <type>",
      "Sort filter: recent, helpful, updated, funny",
      { default: "recent" },
    )
    .option(
      "--language <lang>",
      "Language code (e.g. english, schinese) or 'all'",
      { default: "all" },
    )
    .option("--review-type <type>", "Review type: all, positive, negative", {
      default: "all",
    })
    .option("--purchase-type <type>", "Purchase type: all, steam, non_steam", {
      default: "all",
    })
    .option(
      "--refresh",
      "Pull new or edited reviews (recent or updated only) or resume a pending refresh",
    )
    .option("--fresh", "Restart from page 1 while keeping stored reviews")
    .option(
      "--export",
      "Export all stored reviews for this App ID to NDJSON after fetching",
    )
    .option("-d, --delay <ms>", "Delay between requests in ms", {
      default: DEFAULT_DELAY_MS,
    })
    .option("-k, --api-key <key>", "Steam API key (defaults to STEAM_API_KEY)")
    .example("bun run start fetch 3263320")
    .example("bun run start fetch --appid 3263320 --refresh")
    .action(handleFetchCli);
}

async function handleFetchCli(
  positionalAppid: unknown,
  values: FetchCliOptions,
): Promise<void> {
  if (values.appid !== undefined && positionalAppid !== undefined) {
    throw new Error(
      "Pass the Steam App ID either as a positional argument or with --appid.",
    );
  }
  const appid = parseAppId(values.appid ?? positionalAppid);
  const limit = parseNonNegativeInt(values.limit, "--limit");
  const delayMs = parseNonNegativeInt(values.delay, "--delay");
  const dbPath = resolve(readTextOption(values.db, "--db"));
  const filter = parseReviewFilter(readTextOption(values.filter, "--filter"));
  const reviewType = parseReviewType(
    readTextOption(values.reviewType, "--review-type"),
  );
  const purchaseType = parsePurchaseType(
    readTextOption(values.purchaseType, "--purchase-type"),
  );
  const languages = [readTextOption(values.language, "--language")];
  const apiKey =
    values.apiKey === undefined
      ? process.env.STEAM_API_KEY
      : readTextOption(values.apiKey, "--api-key");
  const refresh = readBooleanFlag(values.refresh, "--refresh");
  const fresh = readBooleanFlag(values.fresh, "--fresh");
  const exportPath = readBooleanFlag(values.export, "--export")
    ? defaultExportPath(appid)
    : undefined;

  const controller = new AbortController();
  let sigCount = 0;
  const onSignal = () => {
    sigCount++;
    if (sigCount === 1) {
      console.log(
        "\nInterrupt received — finishing current page and closing SQLite cleanly...",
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
      filter,
      languages,
      reviewType,
      purchaseType,
      delayMs,
      apiKey,
      refresh,
      fresh,
      exportPath,
      signal: controller.signal,
    });
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }

  if (exportPath !== undefined && !controller.signal.aborted) {
    await runExport({ appid, dbPath, outputPath: exportPath });
  }
}

async function cacheAppName(
  db: ReviewsDatabase,
  appid: number,
  signal?: AbortSignal,
): Promise<void> {
  const name = await fetchAppName(appid, signal);
  if (name === null) return;

  db.saveAppName(appid, name);
  const displayName = formatAppName(name);
  if (displayName !== null)
    console.log(`App: ${displayName} (App ID ${appid})`);
}

export async function runFetch(
  options: FetchCommandOptions,
): Promise<FetchCommandSummary> {
  validateFetchOptions(options);

  using db = new ReviewsDatabase(options.dbPath);
  const plan = prepareFetch(db, options);
  const cachedName = db.getAppName(options.appid);
  const storedAtStart = db.countReviews(options.appid);
  for (const message of formatFetchHeader(
    options,
    plan,
    cachedName,
    storedAtStart,
  )) {
    console.log(message);
  }

  let run = createFetchRun();
  if (plan.mode.kind === "completed") {
    console.log(
      "Use --refresh to fetch newest reviews, or --fresh to restart from page 1.",
    );
    return summarizeFetch(run, storedAtStart, false, true);
  }

  const client = options.client ?? new SteamReviewsClient(options.apiKey);
  const storedMatchingAtStart = plan.trackStored
    ? db.countReviewsForQuery(options.appid, plan.queryKey)
    : 0;
  let progress = createProgressState(performance.now(), storedMatchingAtStart);
  let needsAppName = cachedName === null;

  for await (const page of client.iteratePages({
    appid: options.appid,
    limit: options.limit,
    delayMs: options.delayMs,
    initialCursor: plan.mode.initialCursor,
    filter: options.filter,
    languages: options.languages,
    review_type: options.reviewType,
    purchase_type: options.purchaseType,
    signal: options.signal,
  })) {
    const isLastPageFromApi =
      !page.nextCursor || page.nextCursor === page.cursor;
    const batch = persistPage(db, options, plan, page, isLastPageFromApi);
    run = recordPage(run, page, batch, isLastPageFromApi);

    const completed = plan.trackStored
      ? db.countReviewsForQuery(options.appid, plan.queryKey)
      : run.totalYielded;
    const update = calculateProgress(progress, {
      options,
      plan,
      page,
      batch,
      run,
      completed,
      now: performance.now(),
      isLastPageFromApi,
      interrupted: Boolean(options.signal?.aborted),
    });
    progress = update.state;
    for (const message of update.messages) console.log(message);

    if (needsAppName && page.reviews.length > 0 && !options.signal?.aborted) {
      needsAppName = false;
      await cacheAppName(db, options.appid, options.signal);
    }

    if (shouldStopRefresh(options, page, batch)) {
      db.clearRefreshCursor(options.appid, plan.queryKey);
      run = { ...run, stoppedEarlyOnRefresh: true };
      console.log("Reached already-stored reviews; stopping refresh early.");
      break;
    }
  }

  const interrupted = Boolean(options.signal?.aborted);
  finalizeFetch(db, options, plan, run, interrupted);

  const summary = summarizeFetch(
    run,
    db.countReviews(options.appid),
    interrupted,
  );
  for (const message of formatFetchSummary(
    options,
    summary,
    performance.now() - progress.startTime,
  )) {
    console.log(message);
  }
  return summary;
}
