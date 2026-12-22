import { lstatSync } from "node:fs";
import { link, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { CAC } from "cac";
import type { ReviewType } from "../filters.ts";
import {
  type DatabaseOptions,
  type ExportFormat,
  parseAppId,
  parseExportFormat,
  parseNonNegativeInt,
  parseReviewType,
  readBooleanFlag,
  readTextOption,
} from "./args.ts";
import { openSourceDatabase } from "./source-db.ts";

interface ExportCliOptions extends DatabaseOptions {
  format?: unknown;
  output?: unknown;
  overwrite?: unknown;
  language: unknown;
  reviewType: unknown;
  limit: unknown;
}

export function registerExportCommand(cli: CAC): void {
  cli
    .command("export [appid]", "Export stored reviews to a file")
    .usage("export [appid] [options]")
    .option(
      "--format <format>",
      "Output format: ndjson or json (from output extension, or ndjson)",
    )
    .option(
      "-o, --output <file>",
      "Output file path (default: ./reviews[-<appid>].<format>)",
    )
    .option("--overwrite", "Replace an existing output file")
    .option("--language <lang>", "Filter by language", { default: "all" })
    .option(
      "--review-type <type>",
      "Filter sentiment: all, positive, negative",
      { default: "all" },
    )
    .option("-l, --limit <number>", "Max reviews to export (0 = unlimited)", {
      default: 0,
    })
    .action(handleExportCli);
}

async function handleExportCli(
  positionalAppid: unknown,
  values: ExportCliOptions,
): Promise<void> {
  if (values.appid !== undefined && positionalAppid !== undefined) {
    throw new Error(
      "Pass the Steam App ID either as a positional argument or with --appid.",
    );
  }
  const rawAppid = values.appid ?? positionalAppid;
  const appid = rawAppid === undefined ? undefined : parseAppId(rawAppid);
  const dbPath = resolve(readTextOption(values.db, "--db"));
  const output =
    values.output === undefined
      ? undefined
      : readTextOption(values.output, "--output");
  const extension = output === undefined ? "" : extname(output).toLowerCase();
  const inferredFormat: ExportFormat | undefined =
    extension === ".json"
      ? "json"
      : extension === ".ndjson"
        ? "ndjson"
        : undefined;
  const format =
    values.format === undefined
      ? inferredFormat
      : parseExportFormat(values.format);
  if (inferredFormat !== undefined && inferredFormat !== format) {
    throw new Error(
      `--format ${format} conflicts with the ${extension} output extension.`,
    );
  }
  const overwrite = readBooleanFlag(values.overwrite, "--overwrite");
  const reviewType = parseReviewType(
    readTextOption(values.reviewType, "--review-type"),
  );
  const limit = parseNonNegativeInt(values.limit, "--limit");

  await runExport({
    dbPath,
    outputPath: output === undefined ? undefined : resolve(output),
    format,
    overwrite,
    appid,
    language: readTextOption(values.language, "--language"),
    reviewType,
    limit,
  });
}

export interface ExportCommandOptions {
  dbPath: string;
  outputPath?: string;
  format?: ExportFormat;
  overwrite?: boolean;
  appid?: number;
  language?: string;
  reviewType?: ReviewType;
  limit?: number;
}

function serializeExportRecord(
  appid: number,
  rawJson: string,
  includeAppId: boolean,
): string {
  if (!includeAppId) {
    return rawJson;
  }
  const parsed = JSON.parse(rawJson) as Record<string, unknown>;
  return JSON.stringify({ ...parsed, appid });
}

export function defaultExportPath(
  appid: number | undefined,
  format: ExportFormat = "ndjson",
): string {
  const appSuffix = appid === undefined ? "" : `-${appid}`;
  return resolve(`reviews${appSuffix}.${format}`);
}

export async function runExport(
  options: ExportCommandOptions,
): Promise<{ exportedCount: number; outputPath: string }> {
  const format = options.format ?? "ndjson";
  const requestedOutputPath =
    options.outputPath ?? defaultExportPath(options.appid, format);
  const resolvedDbPath = resolve(options.dbPath);
  const resolvedOutputPath = resolve(requestedOutputPath);
  using db = openSourceDatabase(resolvedDbPath);

  const dbRealPath = await realpath(resolvedDbPath);
  const outputDir = await realpath(dirname(resolvedOutputPath));
  const outputPath = join(outputDir, basename(resolvedOutputPath));
  const protectedPaths = [resolvedDbPath, dbRealPath].flatMap((path) =>
    ["", "-wal", "-shm", "-journal"].map((suffix) => path + suffix),
  );
  if (
    protectedPaths.includes(outputPath) ||
    protectedPaths.includes(resolvedOutputPath)
  ) {
    throw new Error(
      `Export output path (${resolvedOutputPath}) must not overwrite the SQLite database file.`,
    );
  }

  const outputExistsError = () =>
    new Error(
      `Output file already exists: ${resolvedOutputPath}. Pass --overwrite to the export command to replace it.`,
    );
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
      if (format === "json") {
        writer.write("[\n");
      }

      for (const row of db.iterateExportRecords({
        appid: options.appid,
        language: options.language,
        reviewType: options.reviewType,
        limit: options.limit,
      })) {
        const payload = serializeExportRecord(
          row.appid,
          row.rawJson,
          includeAppId,
        );
        if (format === "ndjson") {
          writer.write(`${payload}\n`);
        } else {
          if (exportedCount > 0) {
            writer.write(",\n");
          }
          writer.write(`  ${payload}`);
        }
        exportedCount++;
      }

      if (format === "json") {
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
    `Exported ${exportedCount} reviews (${format}) to ${requestedOutputPath}`,
  );
  return { exportedCount, outputPath: requestedOutputPath };
}
