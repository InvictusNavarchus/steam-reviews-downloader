import { EUserReviewsReviewType } from "../enums.ts";

export interface DatabaseOptions {
  db: unknown;
  appid?: unknown;
}

export function readTextOption(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${name} requires a non-empty text value.`);
  }
  return value;
}

function integerValue(raw: unknown): number {
  if (typeof raw === "number") return raw;
  return typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : NaN;
}

export function parseAppId(raw: unknown): number {
  const value = integerValue(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error("A valid positive integer Steam App ID is required.");
  }
  return value;
}

export function parseNonNegativeInt(raw: unknown, label: string): number {
  const value = integerValue(raw);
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
