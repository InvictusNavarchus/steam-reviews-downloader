import { createTable } from "@visulima/tabular";
import { NO_BORDER } from "@visulima/tabular/style";
import { stringWidth } from "bun";
import { resolve } from "node:path";
import type { CAC } from "cac";
import { fetchAppName, formatAppName } from "../app-metadata.ts";
import {
  type AppStats,
  ReviewsDatabase,
  type ReviewsReader,
  type ScrapeState,
} from "../db.ts";
import {
  type DatabaseOptions,
  parseAppId,
  readBooleanFlag,
  readTextOption,
} from "./args.ts";
import { openSourceDatabase } from "./source-db.ts";

interface StatsCliOptions extends DatabaseOptions {
  backfillAppNames?: unknown;
  format?: unknown;
}

export interface StatsCommandOptions {
  dbPath: string;
  appid?: number;
  backfillAppNames?: boolean;
  format?: "table" | "json";
}

interface TableColumn {
  title: string;
  right?: boolean;
  minWidth?: number;
  maxWidth?: number;
}

const formatCount = new Intl.NumberFormat("en-US").format;

function printTable(columns: TableColumn[], rows: string[][]): void {
  const layout = columns.map((column, index) => {
    const dataWidth = rows.reduce((width, row) => {
      const lines = (row[index] ?? "").split("\n");
      return Math.max(width, ...lines.map((line) => stringWidth(line)));
    }, 0);
    const width = Math.min(
      Math.max(dataWidth, stringWidth(column.title)),
      column.maxWidth ?? Infinity,
    );
    // Keep IDs and counts on one line when the table has to shrink.
    const minWidth = Math.max(
      column.minWidth ?? width,
      column.right ? dataWidth : 0,
    );
    return { width, minWidth };
  });

  const gaps = columns.length - 1;
  const tableWidth = layout.reduce(
    (sum, column) => sum + column.width,
    2 * gaps,
  );
  let overflow = tableWidth - (process.stdout.columns || tableWidth);
  for (const column of layout) {
    const shrink = Math.min(
      Math.max(0, overflow),
      Math.max(0, column.width - column.minWidth),
    );
    column.width -= shrink;
    overflow -= shrink;
  }
  const gap = overflow > 0 ? 1 : 2;

  const table = createTable({
    terminalWidth: layout.reduce(
      (sum, column) => sum + column.width,
      gap * gaps,
    ),
    columnWidths: layout.map(({ width }) => width),
    colAligns: columns.map(({ right }) => (right ? "right" : "left")),
    wordWrap: false,
    truncate: true,
    gap: 0,
    style: {
      border: { ...NO_BORDER, bodyJoin: { char: " ".repeat(gap), width: gap } },
      paddingLeft: 0,
      paddingRight: 0,
    },
  }).setHeaders(columns.map(({ title }) => title));
  for (const row of rows) table.addRow(row);
  console.log(table.toString().replace(/ +$/gm, ""));
}

export function registerStatsCommand(cli: CAC): void {
  cli
    .command("stats", "Show app overview or detailed stats with --appid")
    .usage("stats [options]")
    .option("--format <format>", "Output format: table or json", {
      default: "table",
    })
    .option(
      "--backfill-app-names",
      "Look up missing names for apps with stored reviews",
    )
    .action(handleStatsCli);
}

async function handleStatsCli(values: StatsCliOptions): Promise<void> {
  const dbPath = resolve(readTextOption(values.db, "--db"));
  const appid =
    values.appid === undefined ? undefined : parseAppId(values.appid);
  const backfillAppNames = readBooleanFlag(
    values.backfillAppNames,
    "--backfill-app-names",
  );
  const format = readTextOption(values.format, "--format").toLowerCase();
  if (format !== "table" && format !== "json") {
    throw new Error(`Invalid --format '${format}'. Choose table or json.`);
  }

  await runStats({ dbPath, appid, backfillAppNames, format });
}

export function formatEpochDate(epoch: number | null): string {
  if (epoch === null) return "-";
  const date = new Date(epoch * 1000);
  return Number.isNaN(date.getTime()) ? "-" : date.toISOString().slice(0, 10);
}

function formatPercentage(count: number, total: number): string {
  return total > 0 ? `${((count / total) * 100).toFixed(1)}%` : "-";
}

function summarizeApp(app: AppStats) {
  return {
    ...app,
    positive_percentage:
      app.total_reviews > 0
        ? (app.positive_reviews / app.total_reviews) * 100
        : null,
    negative_percentage:
      app.total_reviews > 0
        ? (app.negative_reviews / app.total_reviews) * 100
        : null,
  };
}

function summarizeFetch(state: ScrapeState) {
  return {
    filter: state.filter,
    languages: state.languages.split(","),
    review_type: state.review_type,
    purchase_type: state.purchase_type,
    status: state.status,
    refresh_pending: Boolean(state.refresh_cursor),
    pages_fetched: state.pages_fetched,
    total_matching: state.total_matching,
    started_at: state.started_at,
    updated_at: state.updated_at,
  };
}

function formatFetchStatus(state?: ScrapeState): string {
  if (!state) return "No record";
  if (state.refresh_cursor) return "Refresh pending";
  return state.status === "in_progress" ? "In progress" : "Completed";
}

function printOverview(
  apps: AppStats[],
  latestStates: Map<number, ScrapeState>,
): void {
  const totalReviews = apps.reduce(
    (total, app) => total + app.total_reviews,
    0,
  );
  console.log(
    `\n${formatCount(apps.length)} ${apps.length === 1 ? "app" : "apps"} · ${formatCount(totalReviews)} ${totalReviews === 1 ? "review" : "reviews"} · ${formatCount(latestStates.size)} ${latestStates.size === 1 ? "app" : "apps"} with fetch records`,
  );
  if (apps.length === 0) {
    console.log("No reviews or fetch records yet.");
    return;
  }

  console.log();
  printTable(
    [
      { title: "App", minWidth: 8, maxWidth: 32 },
      { title: "App ID", right: true },
      { title: "Reviews", right: true },
      { title: "Positive", right: true },
      { title: "Langs", right: true },
      { title: "Last review" },
      { title: "Last fetch" },
      { title: "Fetch status" },
    ],
    apps.map((app) => {
      const state = latestStates.get(app.appid);
      return [
        formatAppName(app.name) ?? "-",
        String(app.appid),
        formatCount(app.total_reviews),
        formatPercentage(app.positive_reviews, app.total_reviews),
        formatCount(app.languages_count),
        formatEpochDate(app.latest_created),
        formatEpochDate(state?.updated_at ?? null),
        formatFetchStatus(state),
      ];
    }),
  );
  console.log(
    "\nFetch date and status refer to the latest saved query for each app.",
  );
  console.log(
    "Run stats --appid <id> for review details and all saved fetch queries.",
  );
}

function getAppDetails(
  db: ReviewsReader,
  app: AppStats,
  states: ScrapeState[],
) {
  return {
    ...summarizeApp(app),
    languages:
      app.total_reviews > 0 ? db.getReviewLanguageCounts(app.appid) : [],
    fetch_queries: states.map((state) => {
      const fetch = summarizeFetch(state);
      return {
        ...fetch,
        stored_matching: db.countReviewsForQuery(app.appid, {
          filter: fetch.filter,
          languages: fetch.languages,
          reviewType: fetch.review_type,
          purchaseType: fetch.purchase_type,
        }),
      };
    }),
  };
}

function printAppDetails(app: ReturnType<typeof getAppDetails>): void {
  const name = formatAppName(app.name);
  console.log(
    `\n${name ? `${name} (App ID ${app.appid})` : `App ID ${app.appid}`}`,
  );
  console.log(`Stored reviews  ${formatCount(app.total_reviews)}`);
  console.log(
    `Positive        ${formatCount(app.positive_reviews)} (${formatPercentage(app.positive_reviews, app.total_reviews)})`,
  );
  console.log(
    `Negative        ${formatCount(app.negative_reviews)} (${formatPercentage(app.negative_reviews, app.total_reviews)})`,
  );
  console.log(
    `Review dates    ${formatEpochDate(app.earliest_created)} to ${formatEpochDate(app.latest_created)}`,
  );
  console.log(`Languages       ${formatCount(app.languages_count)}`);

  if (app.total_reviews > 0) {
    console.log("\nLanguage distribution");
    printTable(
      [
        { title: "Language" },
        { title: "Reviews", right: true },
        { title: "Share", right: true },
      ],
      app.languages.map(({ language, count }) => [
        language,
        formatCount(count),
        formatPercentage(count, app.total_reviews),
      ]),
    );
  }

  console.log("\nFetch queries");
  if (app.fetch_queries.length === 0) {
    console.log("No fetch records for this app.");
    return;
  }

  for (const state of app.fetch_queries) {
    const status = state.status === "in_progress" ? "In progress" : "Completed";
    console.log(
      `\n${state.filter} · language ${state.languages.join(", ")} · recommendation ${state.review_type} · purchase ${state.purchase_type}`,
    );
    console.log(
      `  Status           ${state.refresh_pending ? `${status} (refresh pending)` : status}`,
    );
    console.log(`  Last updated     ${formatEpochDate(state.updated_at)}`);
    console.log(`  Stored matching  ${formatCount(state.stored_matching)}`);
    console.log(
      `  Steam estimate   ${state.total_matching === null ? "-" : formatCount(state.total_matching)}`,
    );
    console.log(`  Pages fetched    ${formatCount(state.pages_fetched)}`);
  }
}

export async function runStats(options: StatsCommandOptions): Promise<void> {
  using db = openSourceDatabase(options.dbPath, {
    writable: options.backfillAppNames,
  });
  const stats = db.getAppStats(options.appid);

  if (db instanceof ReviewsDatabase) {
    for (const app of stats) {
      if (app.name !== null) continue;
      const name = await fetchAppName(app.appid);
      if (name === null) continue;
      db.saveAppName(app.appid, name);
      app.name = name;
    }
  }

  const states = db.listScrapeStates(options.appid);
  const appsById = new Map(stats.map((app) => [app.appid, app]));
  const latestStates = new Map<number, ScrapeState>();
  // listScrapeStates returns each app's queries in descending update order.
  for (const state of states) {
    if (latestStates.has(state.appid)) continue;
    latestStates.set(state.appid, state);
    if (!appsById.has(state.appid)) {
      appsById.set(state.appid, {
        appid: state.appid,
        name: db.getAppName(state.appid),
        total_reviews: 0,
        positive_reviews: 0,
        negative_reviews: 0,
        earliest_created: null,
        latest_created: null,
        languages_count: 0,
      });
    }
  }

  if (options.format !== "json") console.log(`Database: ${options.dbPath}`);
  if (options.appid !== undefined) {
    const app = appsById.get(options.appid);
    const details = app ? getAppDetails(db, app, states) : null;
    if (options.format === "json") {
      console.log(
        JSON.stringify({
          database: options.dbPath,
          appid: options.appid,
          app: details,
        }),
      );
    } else if (details) {
      printAppDetails(details);
    } else {
      console.log(`\nNo reviews or fetch records for App ID ${options.appid}.`);
    }
    return;
  }

  const apps = [...appsById.values()].sort(
    (a, b) => b.total_reviews - a.total_reviews || a.appid - b.appid,
  );
  if (options.format === "json") {
    console.log(
      JSON.stringify({
        database: options.dbPath,
        total_reviews: apps.reduce(
          (total, app) => total + app.total_reviews,
          0,
        ),
        apps_with_fetch_records: latestStates.size,
        apps: apps.map((app) => {
          const latest = latestStates.get(app.appid);
          return {
            ...summarizeApp(app),
            latest_fetch: latest ? summarizeFetch(latest) : null,
          };
        }),
      }),
    );
  } else {
    printOverview(apps, latestStates);
  }
}
