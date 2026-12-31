import { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { CAC } from "cac";
import {
  type ExtractedReviewColumns,
  hasRawJson,
  reconstructReview,
} from "../db.ts";
import { importedReviewSchema } from "../review-schema.ts";
import { type DatabaseOptions, readTextOption, tryParseAppId } from "./args.ts";

export function registerMigrateCommand(cli: CAC): void {
  cli
    .command(
      "migrate",
      "Verify legacy reviews, remove raw JSON and compact the database",
    )
    .action((options: DatabaseOptions) => {
      if (options.appid !== undefined)
        throw new Error(
          "Migration applies to the entire database. Omit --appid.",
        );
      migrateReviews(readTextOption(options.db, "--db"));
    });
}

type LegacyRow = ExtractedReviewColumns & { raw_json: string };

function verifyReview(row: LegacyRow): void {
  const { appid, ...source } = importedReviewSchema.parse(
    JSON.parse(row.raw_json),
  );
  if (appid !== undefined && tryParseAppId(appid) !== row.appid) {
    throw new Error("Conflicting embedded App ID");
  }
  // Compare the actual export shape, including omission of absent optional keys.
  const exported = JSON.parse(JSON.stringify(reconstructReview(row)));
  if (!isDeepStrictEqual(source, exported)) {
    throw new Error("Structured columns cannot reproduce the stored review");
  }
}

export function migrateReviews(filename: string): void {
  using db = new Database(filename, {
    readwrite: true,
    create: false,
    strict: true,
  });
  if (
    !db
      .query(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='reviews'",
      )
      .get()
  ) {
    throw new Error("Missing reviews table");
  }
  const migrate = db.transaction(() => {
    if (!hasRawJson(db)) return false;
    // Earlier versions substituted zero for omitted playtimes. Explicit zeros are real.
    db.run(`UPDATE reviews SET author_playtime_at_review = NULL
      WHERE author_playtime_at_review = 0 AND json_type(raw_json, '$.author.playtime_at_review') IS NULL`);
    db.run(`UPDATE reviews SET author_deck_playtime_at_review = NULL
      WHERE author_deck_playtime_at_review = 0 AND json_type(raw_json, '$.author.deck_playtime_at_review') IS NULL`);
    const rows = db.prepare<LegacyRow, []>("SELECT * FROM reviews");
    try {
      for (const row of rows.iterate()) {
        try {
          verifyReview(row);
        } catch (error) {
          throw new Error(
            `Cannot migrate app ${row.appid}, review ${row.recommendationid}: ${String(error)}`,
            { cause: error },
          );
        }
      }
    } finally {
      rows.finalize();
    }
    db.run("ALTER TABLE reviews DROP COLUMN raw_json");
    return true;
  });
  if (!migrate.immediate()) {
    console.log("Reviews already use structured storage.");
    return;
  }
  console.log("Migration committed. Compacting database...");
  db.run("VACUUM");
}
