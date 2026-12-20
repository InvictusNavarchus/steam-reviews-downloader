import { resolve } from "node:path";
import type { CAC } from "cac";
import { type DatabaseOptions, parseNonNegativeInt, readTextOption } from "./args.ts";
import { openSourceDatabase } from "./source-db.ts";

interface QueryCliOptions extends DatabaseOptions {
  limit?: unknown;
}

export function registerQueryCommand(cli: CAC): void {
  cli.command("query [sql]", "Execute read-only SQL and return JSON")
    .usage("query [sql] [options]")
    .option("-l, --limit <number>", "Max result rows (0 = unlimited)", { default: 100 })
    .action(handleQueryCli);
}

async function handleQueryCli(positionalSql: unknown, values: QueryCliOptions): Promise<void> {
  if (values.appid !== undefined) {
    throw new Error("Filter App IDs in SQL when using query.");
  }
  const dbPath = resolve(readTextOption(values.db, "--db"));
  const limit = parseNonNegativeInt(values.limit, "--limit");
  if (positionalSql === undefined && process.stdin.isTTY) {
    throw new Error("Provide a SQL statement as an argument or via stdin.");
  }
  const sql = readTextOption(positionalSql ?? await Bun.stdin.text(), "SQL").trim();

  using source = openSourceDatabase(dbPath);
  source.db.run("PRAGMA query_only = ON");
  using statement = source.db.prepare<Record<string, unknown>, []>(sql);
  if (!statement.readonly || !statement.reader) {
    throw new Error("query requires a read-only statement that returns rows.");
  }
  if (statement.paramsCount !== 0) {
    throw new Error("query requires SQL with no unbound parameters.");
  }
  // Bun prepares only the first statement. Reject additional SQL rather than silently ignoring it.
  const preparedSql = statement.toString();
  const remainder = sql.slice(preparedSql.length).replace(/--[^\r\n]*|\/\*[\s\S]*?\*\//g, "").trim();
  if (!sql.startsWith(preparedSql) || remainder !== "") {
    throw new Error("query accepts a single SQL statement.");
  }
  const columns = statement.columnNames;
  if (new Set(columns).size !== columns.length) {
    throw new Error("query requires unique column names. Use SQL aliases for duplicate names.");
  }
  statement.safeIntegers(true);
  const rows: Record<string, unknown>[] = [];
  let truncated = false;
  for (const row of statement.iterate()) {
    if (limit > 0 && rows.length >= limit) {
      truncated = true;
      break;
    }
    rows.push(row);
  }

  console.log(JSON.stringify({ columns, rows, truncated }, (_, value: unknown) => {
    if (typeof value === "bigint") {
      const numericValue = Number(value);
      return Number.isSafeInteger(numericValue) ? numericValue : value.toString();
    }
    if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
    return value;
  }));
}
