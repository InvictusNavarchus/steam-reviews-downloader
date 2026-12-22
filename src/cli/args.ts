import {
  PURCHASE_TYPE_API_VALUES,
  type PurchaseType,
  REVIEW_FILTER_API_VALUES,
  REVIEW_TYPE_API_VALUES,
  type ReviewFilter,
  type ReviewType,
} from "../filters.ts";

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

export function readBooleanFlag(value: unknown, name: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    throw new Error(`${name} does not accept a value.`);
  }
  return value;
}

function integerValue(raw: unknown): number {
  if (typeof raw === "number") return raw;
  return typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : NaN;
}

export function tryParseAppId(raw: unknown): number | undefined {
  const value = integerValue(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function parseAppId(raw: unknown): number {
  const value = tryParseAppId(raw);
  if (value === undefined) {
    throw new Error("A valid positive integer Steam App ID is required.");
  }
  return value;
}

export function parseNonNegativeInt(raw: unknown, label: string): number {
  const value = integerValue(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      `A valid non-negative integer ${label} is required (got '${raw}').`,
    );
  }
  return value;
}

function parseChoice<T extends string>(
  raw: string,
  flag: string,
  allowed: Readonly<Record<T, unknown>>,
): T {
  const normalized = raw.toLowerCase();
  if (Object.hasOwn(allowed, normalized)) {
    return normalized as T;
  }
  const keys = Object.keys(allowed);
  const list =
    keys.length > 2
      ? `${keys.slice(0, -1).join(", ")}, or ${keys.at(-1)}`
      : keys.join(" or ");
  throw new Error(`Invalid ${flag} '${raw}'. Choose ${list}.`);
}

const EXPORT_FORMATS = {
  ndjson: true,
  json: true,
} as const;
export type ExportFormat = keyof typeof EXPORT_FORMATS;

export function parseExportFormat(raw: unknown): ExportFormat {
  if (typeof raw === "string") {
    return parseChoice(raw, "--format", EXPORT_FORMATS);
  }
  throw new Error(`Invalid --format '${raw}'. Choose ndjson or json.`);
}

export function parseReviewFilter(raw: string): ReviewFilter {
  return parseChoice(raw, "--filter", REVIEW_FILTER_API_VALUES);
}

export function parseReviewType(raw: string): ReviewType {
  return parseChoice(raw, "--review-type", REVIEW_TYPE_API_VALUES);
}

export function parsePurchaseType(raw: string): PurchaseType {
  return parseChoice(raw, "--purchase-type", PURCHASE_TYPE_API_VALUES);
}
