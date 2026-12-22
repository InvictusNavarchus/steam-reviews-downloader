import { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { ReviewsDatabase, ReviewsReader } from "../db.ts";

export function openSourceDatabase(
  dbPath: string,
  { writable = false } = {},
): ReviewsReader {
  if (!statSync(dbPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Source database file not found: ${dbPath}`);
  }
  return writable
    ? new ReviewsDatabase(dbPath, { create: false })
    : new ReviewsReader(new Database(dbPath, { readonly: true, strict: true }));
}
