import { statSync } from "node:fs";
import { ReviewsDatabase } from "../db.ts";

export function openSourceDatabase(dbPath: string): ReviewsDatabase {
  if (!statSync(dbPath, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Source database file not found: ${dbPath}`);
  }
  return new ReviewsDatabase(dbPath, { create: false });
}
