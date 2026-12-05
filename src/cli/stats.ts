import { createTable } from "@visulima/tabular";
import { NO_BORDER } from "@visulima/tabular/style";
import { stringWidth, stripANSI } from "bun";
import { resolve } from "node:path";
import type { CAC } from "cac";
import { fetchAppName } from "../app-metadata.ts";
import { type DatabaseOptions, parseAppId, readBooleanFlag, readTextOption } from "./args.ts";
import { openSourceDatabase } from "./source-db.ts";

interface StatsCliOptions extends DatabaseOptions {
  backfillAppNames?: unknown;
}

export interface StatsCommandOptions {
  dbPath: string;
  appid?: number;
  backfillAppNames?: boolean;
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
    const width = Math.min(Math.max(dataWidth, stringWidth(column.title)), column.maxWidth ?? Infinity);
    // Keep IDs and counts on one line when the table has to shrink.
    const minWidth = Math.max(column.minWidth ?? width, column.right ? dataWidth : 0);
    return { width, minWidth };
  });

  const gaps = columns.length - 1;
  const tableWidth = layout.reduce((sum, column) => sum + column.width, 2 * gaps);
  let overflow = tableWidth - (process.stdout.columns || tableWidth);
  for (const column of layout) {
    const shrink = Math.min(Math.max(0, overflow), Math.max(0, column.width - column.minWidth));
    column.width -= shrink;
    overflow -= shrink;
  }
  const gap = overflow > 0 ? 1 : 2;

  const table = createTable({
    terminalWidth: layout.reduce((sum, column) => sum + column.width, gap * gaps),
    columnWidths: layout.map(({ width }) => width),
    colAligns: columns.map(({ right }) => (right ? "right" : "left")),
    wordWrap: { wrapMode: "BREAK_WORDS" },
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
  cli.command("stats", "Show stored review counts and fetch progress")
    .usage("stats [options]")
    .option("--backfill-app-names", "Look up missing names for apps with stored reviews")
    .action(handleStatsCli);
}

async function handleStatsCli(values: StatsCliOptions): Promise<void> {
  const dbPath = resolve(readTextOption(values.db, "--db"));
  const appid = values.appid === undefined ? undefined : parseAppId(values.appid);
  const backfillAppNames = readBooleanFlag(values.backfillAppNames, "--backfill-app-names");

  await runStats({ dbPath, appid, backfillAppNames });
}

export function formatEpochDate(epoch: number | null): string {
  if (epoch === null) return "-";
  const date = new Date(epoch * 1000);
  return Number.isNaN(date.getTime()) ? "-" : date.toISOString().slice(0, 10);
}

export async function runStats(options: StatsCommandOptions): Promise<void> {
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

  if (stats.length === 0) {
    console.log("\nNo reviews stored yet.");
  } else {
    console.log("\nStored apps");
    printTable(
      [
        { title: "App", minWidth: 14, maxWidth: 32 },
        { title: "App ID", right: true },
        { title: "Reviews", right: true },
        { title: "Pos.", right: true },
        { title: "Neg.", right: true },
        { title: "Positive", right: true },
        { title: "Langs", right: true },
        { title: "Review dates", minWidth: 13 },
      ],
      stats.map((app) => {
        const name = stripANSI(app.name ?? "").replace(/[\s\p{Cc}]+/gu, " ").trim();
        const positivePct = app.total_reviews > 0 ? (app.positive_reviews / app.total_reviews) * 100 : 0;
        return [
          name || "-",
          String(app.appid),
          formatCount(app.total_reviews),
          formatCount(app.positive_reviews),
          formatCount(app.negative_reviews),
          `${positivePct.toFixed(1)}%`,
          formatCount(app.languages_count),
          `${formatEpochDate(app.earliest_created)} to ${formatEpochDate(app.latest_created)}`,
        ];
      })
    );
  }

  if (states.length > 0) {
    console.log("\nScrape progress");
    printTable(
      [
        { title: "App ID", right: true },
        { title: "Status", minWidth: 9 },
        { title: "Filter" },
        { title: "Lang", minWidth: 11, maxWidth: 24 },
        { title: "Type" },
        { title: "Purchase" },
        { title: "Pages", right: true },
        { title: "Est. reviews", right: true, minWidth: 7 },
        { title: "Updated" },
      ],
      states.map((state) => {
        const status = state.status === "in_progress" ? "in progress" : state.status;
        return [
          String(state.appid),
          state.refresh_cursor ? `${status}\nrefresh pending` : status,
          state.filter,
          state.languages.replaceAll(",", ", "),
          state.review_type,
          state.purchase_type,
          formatCount(state.pages_fetched),
          state.total_matching === null ? "-" : formatCount(state.total_matching),
          formatEpochDate(state.updated_at),
        ];
      })
    );
  }
}
