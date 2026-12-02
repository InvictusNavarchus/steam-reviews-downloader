import type { Command } from "cac";
import { EUserReviewsReviewType } from "../enums.ts";

export interface DatabaseOptions {
  db: string;
  appid?: string;
}

export function addDatabaseOptions(command: Command, appidDescription: string): Command {
  return command
    .option("--db <file>", "SQLite database path", { default: "reviews.sqlite" })
    .option("-a, --appid <number>", appidDescription);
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
