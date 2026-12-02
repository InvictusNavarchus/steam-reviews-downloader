import { lstatSync } from "node:fs";
import { link, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import {
  DEFAULT_DB_FILE,
  parseCommandArgs,
  parseNonNegativeInt,
  parsePositiveInt,
  parseReviewType,
  printCommandHelp,
  rejectPositionals,
  sharedOptions,
} from "./args.ts";
import { openSourceDatabase } from "./source-db.ts";

export const exportHelp = `Usage: bun run start export [options]

Export stored reviews to a file.

Options:
      --db <file>               SQLite database path (default: ./reviews.sqlite)
  -a, --appid <number>          Filter by Steam App ID (omit to export all apps with per-row appid)
      --format <format>         Output format: ndjson or json (from output extension, or ndjson)
  -o, --output <file>           Output file path (default: ./reviews[-<appid>].<format>)
      --overwrite               Replace an existing output file
      --language <lang>         Filter by language (default: all)
      --review-type <type>      Filter sentiment: all, positive, negative (default: all)
  -l, --limit <number>          Max reviews to export (default: 0 = unlimited)`;

export async function handleExportCli(args: string[]): Promise<void> {
  const { values, positionals } = parseCommandArgs(args, {
    ...sharedOptions,
    format: { type: "string" },
    output: { type: "string", short: "o" },
    overwrite: { type: "boolean" },
    language: { type: "string", default: "all" },
    "review-type": { type: "string", default: "all" },
    limit: { type: "string", short: "l", default: "0" },
  });

  if (values.help) {
    printCommandHelp(exportHelp);
    return;
  }

  rejectPositionals("export", positionals);
  const dbPath = resolve(process.cwd(), values.db ?? DEFAULT_DB_FILE);
  const appid = values.appid
    ? parsePositiveInt(values.appid, "Steam App ID")
    : undefined;
  const extension = values.output ? extname(values.output).toLowerCase() : "";
  const inferredFormat = extension === ".json" ? "json" : extension === ".ndjson" ? "ndjson" : undefined;
  const format = values.format ?? inferredFormat ?? "ndjson";
  if (format !== "json" && format !== "ndjson") {
    throw new Error(`Invalid --format '${format}'. Choose ndjson or json.`);
  }
  if (inferredFormat !== undefined && inferredFormat !== format) {
    throw new Error(`--format ${format} conflicts with the ${extension} output extension.`);
  }
  const reviewTypeInfo = parseReviewType(values["review-type"]);
  const limit = parseNonNegativeInt(values.limit, "--limit");

  const defaultName =
    appid !== undefined ? `reviews-${appid}.${format}` : `reviews.${format}`;
  const outputPath = resolve(process.cwd(), values.output ?? defaultName);

  await runExport({
    dbPath,
    outputPath,
    format,
    overwrite: values.overwrite,
    appid,
    language: values.language,
    reviewType: reviewTypeInfo.name,
    limit,
  });
}

export interface ExportCommandOptions {
  dbPath: string;
  outputPath: string;
  format: "ndjson" | "json";
  overwrite?: boolean;
  appid?: number;
  language?: string;
  reviewType?: "all" | "positive" | "negative";
  limit?: number;
}

function serializeExportRecord(appid: number, rawJson: string, includeAppId: boolean): string {
  if (!includeAppId) {
    return rawJson;
  }
  const parsed = JSON.parse(rawJson) as Record<string, unknown>;
  return JSON.stringify({ ...parsed, appid });
}

export async function runExport(
  options: ExportCommandOptions
): Promise<{ exportedCount: number; outputPath: string }> {
  const resolvedDbPath = resolve(options.dbPath);
  const resolvedOutputPath = resolve(options.outputPath);
  using db = openSourceDatabase(resolvedDbPath);

  const dbRealPath = await realpath(resolvedDbPath);
  const outputDir = await realpath(dirname(resolvedOutputPath));
  const outputPath = join(outputDir, basename(resolvedOutputPath));
  const protectedPaths = [resolvedDbPath, dbRealPath].flatMap((path) =>
    ["", "-wal", "-shm", "-journal"].map((suffix) => path + suffix)
  );
  if (protectedPaths.includes(outputPath) || protectedPaths.includes(resolvedOutputPath)) {
    throw new Error(`Export output path (${resolvedOutputPath}) must not overwrite the SQLite database file.`);
  }

  const outputExistsError = () => new Error(`Output file already exists: ${resolvedOutputPath}. Pass --overwrite to replace it.`);
  if (!options.overwrite && lstatSync(outputPath, { throwIfNoEntry: false })) {
    throw outputExistsError();
  }

  // Keep single-app exports as untouched raw Steam JSON; attach appid on all-app exports
  // so multi-app dumps identify each review's game and can round-trip on import.
  const includeAppId = options.appid === undefined;
  let exportedCount = 0;

  const tempDir = await mkdtemp(join(outputDir, ".steam-reviews-export-"));
  const tempPath = join(tempDir, "data");
  try {
    const writer = Bun.file(tempPath).writer();
    try {
      if (options.format === "json") {
        writer.write("[\n");
      }

      for (const row of db.iterateExportRecords({
        appid: options.appid,
        language: options.language,
        reviewType: options.reviewType,
        limit: options.limit,
      })) {
        const payload = serializeExportRecord(row.appid, row.rawJson, includeAppId);
        if (options.format === "ndjson") {
          writer.write(`${payload}\n`);
        } else {
          if (exportedCount > 0) {
            writer.write(",\n");
          }
          writer.write(`  ${payload}`);
        }
        exportedCount++;
      }

      if (options.format === "json") {
        writer.write(exportedCount > 0 ? "\n]\n" : "]\n");
      }
    } finally {
      await writer.end();
    }

    if (options.overwrite) {
      await rename(tempPath, outputPath);
    } else {
      try {
        // A concurrent export can create the target after the preflight check.
        await link(tempPath, outputPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          throw outputExistsError();
        }
        throw error;
      }
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }

  console.log(
    `Exported ${exportedCount} reviews (${options.format}) to ${options.outputPath}`
  );
  return { exportedCount, outputPath: options.outputPath };
}
