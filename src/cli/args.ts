import { parseArgs, type ParseArgsConfig } from "node:util";
import { EUserReviewsReviewType } from "../enums.ts";

export const DEFAULT_DB_FILE = "reviews.sqlite";

export const sharedOptions = {
  appid: { type: "string", short: "a" },
  db: { type: "string", default: DEFAULT_DB_FILE },
  help: { type: "boolean", short: "h" },
} as const;

export function parseCommandArgs<const Options extends NonNullable<ParseArgsConfig["options"]>>(
  args: string[],
  options: Options,
) {
  const parsed = parseArgs({ args, options, allowPositionals: true, tokens: true });
  const seenOptions = new Set<string>();
  for (const token of parsed.tokens) {
    if (token.kind !== "option") continue;
    if (seenOptions.has(token.name)) {
      throw new Error(`Pass --${token.name} only once.`);
    }
    if (token.value !== undefined && token.value.trim() === "") {
      throw new Error(`--${token.name} requires a non-empty value.`);
    }
    seenOptions.add(token.name);
  }
  return parsed;
}

export function rejectPositionals(command: string, positionals: string[]): void {
  if (positionals.length === 0) return;
  const hint = command === "export" || command === "stats" ? " Use --appid <number> to select an app." : "";
  throw new Error(`Unexpected argument '${positionals[0]}' for '${command}'.${hint}`);
}

export function parsePositiveInt(raw: string | undefined, label: string): number {
  if (!raw || !/^\d+$/.test(raw)) {
    throw new Error(`A valid numeric ${label} is required.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`A valid positive integer ${label} is required.`);
  }
  return value;
}

export function parseNonNegativeInt(raw: string | undefined, label: string): number {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new Error(`A valid non-negative integer ${label} is required (got '${raw ?? ""}').`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`A valid non-negative integer ${label} is required (got '${raw}').`);
  }
  return value;
}

export function parseReviewType(typeStr: string): {
  name: "all" | "positive" | "negative";
  enumValue: EUserReviewsReviewType;
} {
  switch (typeStr.toLowerCase()) {
    case "positive":
      return { name: "positive", enumValue: EUserReviewsReviewType.Positive };
    case "negative":
      return { name: "negative", enumValue: EUserReviewsReviewType.Negative };
    case "all":
      return { name: "all", enumValue: EUserReviewsReviewType.All };
    default:
      throw new Error(`Invalid --review-type '${typeStr}'. Choose all, positive, or negative.`);
  }
}

export function printCommandHelp(help: string): void {
  console.log(`${help}\n  -h, --help                    Show this help`);
}
