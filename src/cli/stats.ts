import { resolve } from "node:path";
import {
  DEFAULT_DB_FILE,
  parseCommandArgs,
  parsePositiveInt,
  printCommandHelp,
  rejectPositionals,
  sharedOptions,
} from "./args.ts";
import { openSourceDatabase } from "./source-db.ts";

export const statsHelp = `Usage: bun run start stats [options]

Show stored review counts and fetch progress.

Options:
      --db <file>               SQLite database path (default: ./reviews.sqlite)
  -a, --appid <number>          Optional Steam App ID filter`;

export function handleStatsCli(args: string[]): void {
  const { values, positionals } = parseCommandArgs(args, sharedOptions);

  if (values.help) {
    printCommandHelp(statsHelp);
    return;
  }

  rejectPositionals("stats", positionals);
  const dbPath = resolve(process.cwd(), values.db ?? DEFAULT_DB_FILE);
  const appid = values.appid
    ? parsePositiveInt(values.appid, "Steam App ID")
    : undefined;

  runStats({ dbPath, appid });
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
