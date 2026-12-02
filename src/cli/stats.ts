import { resolve } from "node:path";
import type { CAC } from "cac";
import { fetchAppName } from "../app-metadata.ts";
import { type DatabaseOptions, parseAppId, readTextOption } from "./args.ts";
import { openSourceDatabase } from "./source-db.ts";

interface StatsCliOptions extends DatabaseOptions {
  backfillAppNames?: boolean;
}

export function registerStatsCommand(cli: CAC): void {
  cli.command("stats", "Show stored review counts and fetch progress")
    .usage("stats [options]")
    .option("--backfill-app-names", "Look up missing names for apps with stored reviews")
    .action(handleStatsCli);
}

async function handleStatsCli(values: StatsCliOptions): Promise<void> {
  const dbPath = resolve(readTextOption(values.db, "--db"));
  const appid = values.appid === undefined ? undefined : parseAppId(values.appid);

  await runStats({ dbPath, appid, backfillAppNames: values.backfillAppNames });
}

export function formatEpochDate(epoch: number | null): string {
  if (epoch === null) return "-";
  const date = new Date(epoch * 1000);
  return Number.isNaN(date.getTime()) ? "-" : date.toISOString().slice(0, 10);
}

export async function runStats(options: {
  dbPath: string;
  appid?: number;
  backfillAppNames?: boolean;
}): Promise<void> {
  using db = openSourceDatabase(options.dbPath);
  const stats = db.getAppStats(options.appid);

  if (options.backfillAppNames) {
    for (const app of stats) {
      if (app.name !== null) continue;
      const name = await fetchAppName(app.appid);
      if (name === null) {
        console.warn(`Could not look up the name for App ${app.appid}.`);
        continue;
      }
      db.saveAppName(app.appid, name);
      app.name = name;
    }
  }

  const states = db.listScrapeStates(options.appid);

  console.log(`Database: ${options.dbPath}`);
  console.log("--------------------------------------------------");

  if (stats.length === 0) {
    console.log("No reviews stored yet.");
  } else {
    console.log("Stored Apps:");
    for (const app of stats) {
      const label = app.name === null ? `App ${app.appid}` : `${app.name} (${app.appid})`;
      const positivePct =
        app.total_reviews > 0
          ? ((app.positive_reviews / app.total_reviews) * 100).toFixed(1)
          : "0.0";
      console.log(
        `  ${label}: ${app.total_reviews} reviews (${app.positive_reviews} pos / ${app.negative_reviews} neg, ${positivePct}% positive, ${app.languages_count} languages, ${formatEpochDate(app.earliest_created)} .. ${formatEpochDate(app.latest_created)})`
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
