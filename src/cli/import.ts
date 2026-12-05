import { resolve } from "node:path";
import type { CAC } from "cac";
import { ReviewsDatabase } from "../db.ts";
import { type Review, reviewSchema } from "../review-schema.ts";
import { type DatabaseOptions, parseAppId, readTextOption } from "./args.ts";

const IMPORT_BATCH_SIZE = 1000;

export function registerImportCommand(cli: CAC): void {
  cli.command("import <file>", "Import a JSON or NDJSON review dump")
    .usage("import <file> [options]")
    .action(handleImportCli);
}

async function handleImportCli(rawFile: string, values: DatabaseOptions): Promise<void> {
  if (!rawFile) {
    throw new Error("Input file path is required for 'import'.");
  }

  const inputPath = resolve(process.cwd(), rawFile);
  const appid = values.appid === undefined ? undefined : parseAppId(values.appid);

  const dbPath = resolve(readTextOption(values.db, "--db"));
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

/**
 * Infers a Steam App ID from common filenames like `reviews-751780.ndjson` or `reviews-751780.json`.
 */
export function inferAppIdFromPath(filePath: string): number | undefined {
  const match = /(?:^|[/\\])reviews-(\d+)\.(?:ndjson|json|txt)$/i.exec(filePath);
  if (!match?.[1]) {
    return undefined;
  }
  const appid = Number(match[1]);
  return Number.isSafeInteger(appid) && appid > 0 ? appid : undefined;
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
  const batchesByApp = new Map<number, Review[]>();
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
    const parsed = reviewSchema.safeParse(item);
    if (!parsed.success) {
      skipped++;
      return;
    }

    const review = parsed.data;
    const embeddedAppId = extractRowAppId(review);
    if (Object.hasOwn(review, "appid") && embeddedAppId === undefined) {
      throw new Error(`Invalid embedded App ID for review ${review.recommendationid}.`);
    }
    if (options.appid !== undefined && embeddedAppId !== undefined && options.appid !== embeddedAppId) {
      throw new Error(
        `--appid ${options.appid} conflicts with embedded App ID ${embeddedAppId} for review ${review.recommendationid}.`
      );
    }
    const rowAppId = embeddedAppId ?? options.appid ?? inferredAppId;
    if (rowAppId === undefined) {
      throw new Error(
        `Missing appid for review ${review.recommendationid}. Pass --appid <number> or use a reviews-<appid>.<ext> filename.`
      );
    }

    totalParsed++;
    let list = batchesByApp.get(rowAppId);
    if (!list) {
      list = [];
      batchesByApp.set(rowAppId, list);
    }
    list.push(review);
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
