import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { SteamReviewsClient } from "../src/client.ts";
import { ReviewsDatabase } from "../src/db.ts";
import { runExport, runFetch, runImport } from "../src/index.ts";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "steam-reviews-cli-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function reviewFixture(
  id: string,
  timestampCreated: number,
  overrides: Record<string, unknown> = {}
) {
  return {
    recommendationid: id,
    author: {
      steamid: `steam-${id}`,
      num_reviews: 2,
      playtime_forever: 120,
      playtime_last_two_weeks: 10,
      playtime_at_review: 100,
      deck_playtime_at_review: 0,
      last_played: timestampCreated,
    },
    language: "english",
    review: `Review body ${id}`,
    timestamp_created: timestampCreated,
    timestamp_updated: timestampCreated,
    voted_up: true,
    votes_up: 1,
    votes_funny: 0,
    weighted_vote_score: 0.5,
    comment_count: 0,
    steam_purchase: true,
    received_for_free: false,
    written_during_early_access: false,
    primarily_steam_deck: false,
    refunded: false,
    ...overrides,
  };
}

describe("SQLite CLI Pipeline", () => {
  test("resumes an interrupted fetch from saved cursor and skips when already completed", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "reviews.sqlite");
    const requestedCursors: string[] = [];

    const mockFetch = async (input: string | URL | Request): Promise<Response> => {
      const urlString = input instanceof Request ? input.url : input.toString();
      const url = new URL(urlString);
      const payload = JSON.parse(url.searchParams.get("input_json") ?? "{}");
      const cursor = payload.cursor ?? "*";
      requestedCursors.push(cursor);

      if (cursor === "*") {
        return new Response(
          JSON.stringify({
            response: {
              reviews: [reviewFixture("r3", 300), reviewFixture("r2", 200)],
              cursor: "cursor_2",
              total_matching: 3,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (cursor === "cursor_2") {
        return new Response(
          JSON.stringify({
            response: {
              reviews: [reviewFixture("r1", 100)],
              cursor: "cursor_3",
              total_matching: 3,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      return new Response(
        JSON.stringify({
          response: { reviews: [], cursor: "cursor_3", total_matching: 3 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    try {
      const client = new SteamReviewsClient();

      // Run 1: stop after fetching limit=2 (first page) so scrape stays in_progress
      const run1 = await runFetch({
        appid: 999,
        dbPath,
        limit: 2,
        filter: "recent",
        languages: ["all"],
        reviewType: "all",
        purchaseType: "all",
        delayMs: 0,
        refresh: false,
        fresh: false,
        client,
      });

      expect(run1.inserted).toBe(2);
      expect(run1.totalInDbForApp).toBe(2);
      expect(requestedCursors).toEqual(["*"]);

      // Run 2: resume from cursor_2 without limit -> finishes and marks completed
      const run2 = await runFetch({
        appid: 999,
        dbPath,
        limit: 0,
        filter: "recent",
        languages: ["all"],
        reviewType: "all",
        purchaseType: "all",
        delayMs: 0,
        refresh: false,
        fresh: false,
        client,
      });

      expect(run2.inserted).toBe(1);
      expect(run2.totalInDbForApp).toBe(3);
      expect(requestedCursors).toEqual(["*", "cursor_2", "cursor_3"]);

      // Run 3: already completed -> makes zero API calls
      const callsBefore = requestedCursors.length;
      const run3 = await runFetch({
        appid: 999,
        dbPath,
        limit: 0,
        filter: "recent",
        languages: ["all"],
        reviewType: "all",
        purchaseType: "all",
        delayMs: 0,
        refresh: false,
        fresh: false,
        client,
      });

      expect(run3.alreadyCompleted).toBe(true);
      expect(requestedCursors.length).toBe(callsBefore);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("refresh pulls only newest reviews and stops early at already-stored boundary", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "reviews.sqlite");

    // Seed existing reviews r2 and r1
    {
      using db = new ReviewsDatabase(dbPath);
      db.savePage({
        appid: 500,
        queryKey: {
          filter: "recent",
          languages: ["all"],
          reviewType: "all",
          purchaseType: "all",
        },
        records: [
          { recommendationid: "r2", raw: reviewFixture("r2", 200) },
          { recommendationid: "r1", raw: reviewFixture("r1", 100) },
        ],
        status: "completed",
      });
    }

    const requestedCursors: string[] = [];
    const mockFetch = async (input: string | URL | Request): Promise<Response> => {
      const urlString = input instanceof Request ? input.url : input.toString();
      const url = new URL(urlString);
      const payload = JSON.parse(url.searchParams.get("input_json") ?? "{}");
      const cursor = payload.cursor ?? "*";
      requestedCursors.push(cursor);

      if (cursor === "*") {
        return new Response(
          JSON.stringify({
            response: {
              reviews: [reviewFixture("r4", 400), reviewFixture("r3", 300)],
              cursor: "page_2",
              total_matching: 4,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (cursor === "page_2") {
        // Already stored reviews -> should trigger early stop without fetching page_3
        return new Response(
          JSON.stringify({
            response: {
              reviews: [reviewFixture("r2", 200), reviewFixture("r1", 100)],
              cursor: "page_3",
              total_matching: 4,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      throw new Error(`Unexpected fetch beyond seen boundary: ${cursor}`);
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    try {
      const summary = await runFetch({
        appid: 500,
        dbPath,
        limit: 0,
        filter: "recent",
        languages: ["all"],
        reviewType: "all",
        purchaseType: "all",
        delayMs: 0,
        refresh: true,
        fresh: false,
        client: new SteamReviewsClient(),
      });

      expect(summary.inserted).toBe(2);
      expect(summary.stoppedEarlyOnRefresh).toBe(true);
      expect(summary.totalInDbForApp).toBe(4);
      expect(requestedCursors).toEqual(["*", "page_2"]);

      // Non-chronological filter rejects --refresh
      await expect(
        runFetch({
          appid: 500,
          dbPath,
          limit: 0,
          filter: "helpful",
          languages: ["all"],
          reviewType: "all",
          purchaseType: "all",
          delayMs: 0,
          refresh: true,
          fresh: false,
          client: new SteamReviewsClient(),
        })
      ).rejects.toThrow("--refresh is only supported with chronological filters");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("imports NDJSON and JSON files and exports lossless NDJSON and JSON slices", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "reviews.sqlite");
    const ndjsonIn = join(dir, "reviews-751780.ndjson");
    const jsonIn = join(dir, "reviews-690040.json");
    const ndjsonOut = join(dir, "out.ndjson");
    const jsonOut = join(dir, "out.json");

    const r1 = reviewFixture("10", 1000, { language: "english", voted_up: true, custom_tag: "v1" });
    const r2 = reviewFixture("11", 900, { language: "spanish", voted_up: false });
    const r3 = reviewFixture("20", 800, { language: "english", voted_up: false });

    await Bun.write(ndjsonIn, `${JSON.stringify(r1)}\n${JSON.stringify(r2)}\n`);
    await Bun.write(jsonIn, JSON.stringify([r3], null, 2));

    const importNdjson = await runImport({ dbPath, inputPath: ndjsonIn, appid: 751780 });
    expect(importNdjson).toMatchObject({ totalParsed: 2, inserted: 2, skipped: 0 });

    const importJson = await runImport({ dbPath, inputPath: jsonIn, appid: 690040 });
    expect(importJson).toMatchObject({ totalParsed: 1, inserted: 1, skipped: 0 });

    // Re-importing is idempotent
    const reimport = await runImport({ dbPath, inputPath: ndjsonIn, appid: 751780 });
    expect(reimport).toMatchObject({ inserted: 0, unchanged: 2 });

    // Export filtered NDJSON
    const exportNdjson = await runExport({
      dbPath,
      outputPath: ndjsonOut,
      format: "ndjson",
      appid: 751780,
      language: "english",
      reviewType: "positive",
    });
    expect(exportNdjson.exportedCount).toBe(1);

    const ndjsonLines = (await Bun.file(ndjsonOut).text()).trim().split("\n");
    expect(ndjsonLines.length).toBe(1);
    expect(JSON.parse(ndjsonLines[0]!).custom_tag).toBe("v1");

    // Export all apps as valid JSON array
    const exportJson = await runExport({
      dbPath,
      outputPath: jsonOut,
      format: "json",
    });
    expect(exportJson.exportedCount).toBe(3);

    const parsedArray = (await Bun.file(jsonOut).json()) as Array<{ recommendationid: string }>;
    expect(parsedArray.map((item) => item.recommendationid)).toEqual(["20", "10", "11"]);
  });
});
