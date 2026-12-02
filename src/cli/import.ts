import { resolve } from "node:path";
import type { CAC } from "cac";
import { parseReviewRecord } from "../client.ts";
import { inferAppIdFromPath, ReviewsDatabase } from "../db.ts";
import type { ReviewRecord } from "../types.ts";
import { addDatabaseOptions, type DatabaseOptions, parsePositiveInt } from "./args.ts";

const IMPORT_BATCH_SIZE = 1000;

export function registerImportCommand(cli: CAC): void {
  const command = cli.command("import <file>", "Import a JSON or NDJSON review dump");
  addDatabaseOptions(
    command,
    "App ID for rows without one. Must match embedded IDs. Defaults to the ID in reviews-<appid>.<ext>.",
  )
    .usage("import <file> [options]")
    .action(handleImportCli);
}

async function handleImportCli(rawFile: string, values: DatabaseOptions): Promise<void> {
  if (!rawFile) {
    throw new Error("Input file path is required for 'import'.");
  }

  const inputPath = resolve(process.cwd(), rawFile);
  const appid = values.appid
    ? parsePositiveInt(values.appid, "Steam App ID")
    : undefined;

  const dbPath = resolve(values.db);
  await runImport({ dbPath, inputPath, appid });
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
