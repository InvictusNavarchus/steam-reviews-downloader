import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  parseExportFormat,
  parseNonNegativeInt,
  readBooleanFlag,
  tryParseAppId,
} from "../src/cli/args.ts";
import { runExport } from "../src/cli/export.ts";
import { runFetch } from "../src/cli/fetch.ts";
import {
  calculateProgress,
  createProgressState,
} from "../src/cli/fetch-progress.ts";
import { createFetchRun, recordPage } from "../src/cli/fetch-state.ts";
import { inferAppIdFromPath, runImport } from "../src/cli/import.ts";
import { formatEpochDate, runStats } from "../src/cli/stats.ts";
import { SteamReviewsClient } from "../src/client.ts";
import { ReviewsDatabase, type ScrapeQueryKey } from "../src/db.ts";
import type { Review } from "../src/review-schema.ts";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "steam-reviews-cli-test-"));
  tempDirs.push(dir);
  return dir;
}

function runCli(cwd: string, ...args: string[]) {
  const entry = join(import.meta.dir, "../src/index.ts");
  return Bun.spawnSync([process.execPath, "run", entry, ...args], { cwd });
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
  overrides: Record<string, unknown> = {},
): Review {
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
  test.each([
    [["exprot"], "Unknown command"],
    [["101"], "Unknown command"],
    [["export", "101", "202"], "Unused args"],
    [["stats", "101"], "Unused args"],
    [["import", "first.json", "second.json"], "Unused args"],
    [
      ["fetch", "101", "--appid=202"],
      "either as a positional argument or with --appid",
    ],
    [["fetch", "101", "--filter", "udpated"], "Invalid --filter"],
    [["fetch", "101", "--purchase-type", "steem"], "Invalid --purchase-type"],
    [["fetch", "101", "--limit=-1"], "non-negative integer"],
    [
      ["fetch", "101", "--export", "--refresh", "--fresh"],
      "Cannot combine --refresh and --fresh",
    ],
    [
      ["export", "101", "--appid=202"],
      "either as a positional argument or with --appid",
    ],
    [["export", "0"], "positive integer"],
    [["export", "--appid="], "value is missing"],
    [["export", "--appid=0"], "positive integer"],
    [["export", "--db=001"], "--db requires a non-empty text value"],
    [["export", "--review-type", "negatve"], "Invalid --review-type"],
    [["export", "--format", "jsno"], "Invalid --format"],
    [
      ["export", "--overwrite", "--overwrite"],
      "Expected a single value for --overwrite",
    ],
    [
      ["export", "--overwrite.enabled"],
      "Expected a single value for --overwrite",
    ],
    [["stats", "--output", "reviews.ndjson"], "Unknown option"],
    [["stats", "--format", "ndjson"], "Invalid --format"],
    [["stats", "--", "101"], "Unexpected arguments after --"],
  ] as const)("rejects %j before creating files", (args, message) => {
    const dir = createTempDir();
    const result = runCli(dir, ...args);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(message);
    expect(readdirSync(dir)).toEqual([]);
  });

  test("shows help for the requested command", () => {
    const dir = createTempDir();
    const root = runCli(dir, "--help");
    const noArgs = runCli(dir);
    const fetch = runCli(dir, "fetch", "--help");
    const exp = runCli(dir, "export", "--help");
    const stats = runCli(dir, "stats", "--help");
    expect(root.stdout.toString()).toContain("Commands:");
    expect(noArgs.stdout.toString()).toBe(root.stdout.toString());
    expect(fetch.stdout.toString()).toContain("--refresh");
    expect(fetch.stdout.toString()).toContain("--export");
    expect(exp.exitCode).toBe(0);
    expect(exp.stdout.toString()).toContain("export [appid] [options]");
    expect(exp.stdout.toString()).toContain("--format");
    expect(exp.stdout.toString()).not.toContain("--refresh");
    expect(stats.stdout.toString()).toContain("--backfill-app-names");
    expect(stats.stdout.toString()).toContain("--format");
  });

  test("accepts positional and named fetch App IDs", () => {
    const dir = createTempDir();
    {
      using db = new ReviewsDatabase(join(dir, "reviews.sqlite"));
      db.markScrapeCompleted(101, {
        filter: "recent",
        languages: ["all"],
        reviewType: "all",
        purchaseType: "all",
      });
    }

    for (const args of [
      ["fetch", "101"],
      ["fetch", "--appid", "101"],
      ["fetch", "-a", "101"],
    ]) {
      const result = runCli(dir, ...args);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toContain(
        "Steam reviews for App ID 101",
      );
      expect(result.stdout.toString()).toContain("Already complete");
    }
    expect(readdirSync(dir)).not.toContain("reviews-101.ndjson");
  });

  test("fetch --export uses the same database and exports all stored reviews for the app", async () => {
    const dir = createTempDir();
    const dbPath = "custom.sqlite";
    const output = Bun.file(join(dir, "reviews-101.ndjson"));
    const firstReview = reviewFixture("1", 2000);
    const secondReview = reviewFixture("2", 1000, { language: "spanish" });
    {
      using db = new ReviewsDatabase(join(dir, dbPath));
      db.upsertBatch(101, [firstReview, secondReview]);
      db.saveAppName(101, "Test Game");
      db.upsertBatch(202, [reviewFixture("3", 3000)]);
      db.markScrapeCompleted(101, {
        filter: "recent",
        languages: ["english"],
        reviewType: "all",
        purchaseType: "all",
      });
    }

    const args = [
      "fetch",
      "--appid",
      "101",
      "--db",
      dbPath,
      "--language",
      "english",
      "--limit",
      "1",
      "--export",
    ];
    const result = runCli(dir, ...args);
    expect(result.exitCode).toBe(0);
    const log = result.stdout.toString();
    expect(log).toContain("Steam reviews for Test Game (App ID 101)");
    expect(log).toContain(
      "recent · language english · recommendation all · purchase all",
    );
    expect(log).toContain("2 reviews for this app");
    expect(log).toContain(
      `${join(dir, "reviews-101.ndjson")} (all stored reviews for this app, after successful fetch)`,
    );
    expect(log).toContain("Exported 2 reviews");
    expect(
      (await output.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([firstReview, secondReview]);

    await Bun.write(output, "existing output");
    const refused = runCli(dir, ...args);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr.toString()).toContain(
      "Pass --overwrite to the export command",
    );
    expect(await output.text()).toBe("existing output");
  });

  test("accepts numeric and dash-prefixed filenames with explicit directory paths", async () => {
    const dir = createTempDir();
    const raw = reviewFixture("1", 1000);
    await Bun.write(join(dir, "-dump.ndjson"), `${JSON.stringify(raw)}\n`);

    expect(
      runCli(dir, "import", "-a", "101", "--db", "./001", "./-dump.ndjson")
        .exitCode,
    ).toBe(0);
    expect(
      runCli(
        dir,
        "export",
        "-a",
        "101",
        "--db=./001",
        "--output=./002",
        "--format=json",
      ).exitCode,
    ).toBe(0);
    expect(await Bun.file(join(dir, "002")).json()).toEqual([raw]);
  });

  test("exports one app with a positional App ID and all apps without an ID", async () => {
    const dir = createTempDir();
    const firstReview = reviewFixture("1", 1000);
    const secondReview = reviewFixture("2", 2000);
    {
      using db = new ReviewsDatabase(join(dir, "reviews.sqlite"));
      db.upsertBatch(101, [firstReview]);
      db.upsertBatch(202, [secondReview]);
    }

    expect(runCli(dir, "export", "101", "--format=json").exitCode).toBe(0);
    expect(await Bun.file(join(dir, "reviews-101.json")).json()).toEqual([
      firstReview,
    ]);

    expect(runCli(dir, "export", "--format=json").exitCode).toBe(0);
    expect(await Bun.file(join(dir, "reviews.json")).json()).toEqual([
      { ...firstReview, appid: 101 },
      { ...secondReview, appid: 202 },
    ]);
  });

  test("uses embedded App IDs before the filename and rejects conflicting explicit IDs", async () => {
    const dir = createTempDir();
    const input = "reviews-101.ndjson";
    const reviews = [
      reviewFixture("1", 1000),
      reviewFixture("2", 2000, { appid: "202" }),
    ];
    await Bun.write(
      join(dir, input),
      reviews.map((review) => JSON.stringify(review)).join("\n"),
    );

    const conflict = runCli(dir, "import", input, "--appid", "101");
    expect(conflict.exitCode).toBe(1);
    expect(conflict.stderr.toString()).toContain(
      "--appid 101 conflicts with embedded App ID 202",
    );

    const imported = runCli(dir, "import", input);
    expect(imported.exitCode).toBe(0);
    using db = new ReviewsDatabase(join(dir, "reviews.sqlite"));
    expect(db.countReviews(101)).toBe(1);
    expect(db.countReviews(202)).toBe(1);
  });

  test("rejects unknown import fields instead of silently dropping data", async () => {
    const dir = createTempDir();
    await Bun.write(
      join(dir, "reviews-101.json"),
      JSON.stringify([reviewFixture("1", 1000, { new_field: 1 })]),
    );
    const result = runCli(dir, "import", "reviews-101.json");
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("new_field");
  });

  test("reports a bounded diagnostic when skipping schema-invalid rows on import", async () => {
    const dir = createTempDir();
    const input = "reviews-101.ndjson";
    const lines = [
      JSON.stringify(reviewFixture("1", 1000)),
      JSON.stringify({
        ...reviewFixture("2", 2000),
        weighted_vote_score: "0.5",
      }),
      JSON.stringify({ ...reviewFixture("3", 3000), author: null }),
    ];
    await Bun.write(join(dir, input), lines.join("\n"));

    const imported = runCli(dir, "import", input);
    expect(imported.exitCode).toBe(0);
    const stderr = imported.stderr.toString();
    expect(stderr).toContain("skipped 2 schema-invalid reviews");
    expect(stderr).toContain("weighted_vote_score:");
    expect(stderr.trim().split("\n")).toHaveLength(1);

    using db = new ReviewsDatabase(join(dir, "reviews.sqlite"));
    expect(db.countReviews(101)).toBe(1);
  });

  test("import rejects unpaired surrogates and round-trips valid Unicode", async () => {
    const dir = createTempDir();
    const input = "reviews-101.json";
    const valid = reviewFixture("2", 2000, { review: "a😀b" });
    await Bun.write(
      join(dir, input),
      JSON.stringify([reviewFixture("1", 1000, { review: "a\ud800b" }), valid]),
    );
    const result = runCli(dir, "import", input);
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toContain(
      "review: Text contains an unpaired Unicode surrogate",
    );
    using db = new ReviewsDatabase(join(dir, "reviews.sqlite"));
    expect(
      Array.from(db.iterateRawJson(), (line) => JSON.parse(line)),
    ).toStrictEqual([valid]);
  });

  test("migration checks every legacy review before committing repairs and dropping raw JSON", async () => {
    const dir = createTempDir();
    const path = join(dir, "reviews.sqlite");
    const first = reviewFixture("1", 1);
    const second = reviewFixture("2", 2);
    delete first.author.playtime_at_review;
    delete first.author.deck_playtime_at_review;
    {
      using db = new ReviewsDatabase(path);
      db.upsertBatch(101, [first, second]);
      db.db.run("ALTER TABLE reviews ADD COLUMN raw_json TEXT");
      db.db.run(
        "UPDATE reviews SET raw_json=?,author_playtime_at_review=0,author_deck_playtime_at_review=0 WHERE recommendationid='1'",
        [JSON.stringify(first)],
      );
      db.db.run("UPDATE reviews SET raw_json=? WHERE recommendationid='2'", [
        JSON.stringify({ ...second, future_key: 1 }),
      ]);
    }
    expect(() => new ReviewsDatabase(path)).toThrow("migrate");
    const rejected = runCli(dir, "migrate");
    expect(rejected.exitCode).toBe(1);
    expect(rejected.stderr.toString()).toContain("future_key");
    {
      using db = new Database(path);
      expect(
        db
          .query(
            "SELECT author_playtime_at_review AS p FROM reviews WHERE recommendationid='1'",
          )
          .get(),
      ).toEqual({ p: 0 });
      db.run("UPDATE reviews SET raw_json=? WHERE recommendationid='2'", [
        JSON.stringify({ ...second, review: "different" }),
      ]);
    }
    expect(runCli(dir, "migrate").stderr.toString()).toContain(
      "cannot reproduce",
    );
    {
      using db = new Database(path);
      db.run("UPDATE reviews SET raw_json=? WHERE recommendationid='2'", [
        JSON.stringify({ ...second, appid: "101" }),
      ]);
    }
    expect(runCli(dir, "migrate").exitCode).toBe(0);
    expect(runCli(dir, "migrate").exitCode).toBe(0);
    using db = new ReviewsDatabase(path);
    expect(
      Array.from(db.iterateRawJson(), (line) => JSON.parse(line)),
    ).toStrictEqual([second, first]);
    expect(db.searchReviews("body")).toHaveLength(2);
  });

  test("exports the stored App ID even when legacy raw JSON contains a different one", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "reviews.sqlite");
    const outputPath = join(dir, "reviews-101.json");
    const raw = reviewFixture("1", 1000, { appid: 101 });
    {
      using db = new ReviewsDatabase(dbPath);
      db.upsertBatch(202, [raw]);
      db.db.run("ALTER TABLE reviews ADD COLUMN raw_json TEXT");
      db.db.run("UPDATE reviews SET raw_json = ?", [JSON.stringify(raw)]);
    }

    await runExport({ dbPath, outputPath, format: "json" });
    expect(await Bun.file(outputPath).json()).toEqual([{ ...raw, appid: 202 }]);
    const imported = runCli(
      dir,
      "import",
      outputPath,
      "--db",
      "roundtrip.sqlite",
    );
    expect(imported.exitCode).toBe(0);
    using db = new ReviewsDatabase(join(dir, "roundtrip.sqlite"));
    expect(db.countReviews(101)).toBe(0);
    expect(db.countReviews(202)).toBe(1);
  });

  test("infers export format and requires explicit overwrite", async () => {
    const dir = createTempDir();
    const input = "reviews-101.ndjson";
    const output = "sample.json";
    const raw = reviewFixture("1", 1000);
    await Bun.write(join(dir, input), `${JSON.stringify(raw)}\n`);
    expect(runCli(dir, "import", input).exitCode).toBe(0);

    const conflict = runCli(dir, "export", "--format", "ndjson", "-o", output);
    expect(conflict.exitCode).toBe(1);
    expect(conflict.stderr.toString()).toContain(
      "conflicts with the .json output extension",
    );
    await Bun.write(join(dir, output), "existing output");

    const refused = runCli(dir, "export", "--appid=101", "-o", output);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr.toString()).toContain("Pass --overwrite");
    expect(await Bun.file(join(dir, output)).text()).toBe("existing output");

    const replaced = runCli(
      dir,
      "export",
      "--appid=101",
      "-o",
      output,
      "--overwrite",
    );
    expect(replaced.exitCode).toBe(0);
    expect(await Bun.file(join(dir, output)).json()).toEqual([raw]);
  });

  test.each(["stats", "export"])(
    "%s requires an existing database",
    (command) => {
      const dir = createTempDir();
      const result = runCli(dir, command, "--db", "missing.sqlite");
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain(
        "Source database file not found",
      );
      expect(readdirSync(dir)).toEqual([]);
    },
  );

  test("stats and export read legacy databases without running schema migrations", () => {
    const dir = createTempDir();
    const dbPath = join(dir, "reviews.sqlite");
    {
      using db = new ReviewsDatabase(dbPath);
      db.savePage({
        appid: 101,
        queryKey: {
          filter: "recent",
          languages: ["all"],
          reviewType: "all",
          purchaseType: "all",
        },
        records: [reviewFixture("1", 1000)],
        status: "completed",
      });
      db.db.run("DROP TABLE apps");
      db.db.run("ALTER TABLE scrape_state DROP COLUMN refresh_cursor");
      db.db.run("DROP INDEX idx_reviews_app_stats");
    }
    using db = new Database(dbPath, { readonly: true });
    const schema = db
      .query("SELECT name, sql FROM sqlite_schema ORDER BY name")
      .all();
    const schemaVersion = db.query("PRAGMA schema_version").get();

    const stats = runCli(dir, "stats", "--appid", "101");
    expect(stats.exitCode).toBe(0);
    expect(stats.stdout.toString()).toContain("App ID 101");
    expect(stats.stdout.toString()).toContain("Completed");
    const exported = runCli(dir, "export", "101");
    expect(exported.exitCode).toBe(0);
    expect(
      db.query("SELECT name, sql FROM sqlite_schema ORDER BY name").all(),
    ).toEqual(schema);
    expect(db.query("PRAGMA schema_version").get()).toEqual(schemaVersion);
  });

  test("publishes an empty NDJSON export without replacing concurrent output", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "reviews.sqlite");
    const outputPath = join(dir, "reviews.ndjson");
    new ReviewsDatabase(dbPath).close();
    const options = { dbPath, outputPath, format: "ndjson" } as const;
    const results = await Promise.allSettled([
      runExport(options),
      runExport(options),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    const refusal = results.find((result) => result.status === "rejected");
    expect(refusal?.reason).toBeInstanceOf(Error);
    expect(refusal?.reason.message).toContain("Pass --overwrite");
    expect(await Bun.file(outputPath).exists()).toBe(true);
    expect(await Bun.file(outputPath).text()).toBe("");
    expect(
      readdirSync(dir).filter((name) =>
        name.startsWith(".steam-reviews-export-"),
      ),
    ).toEqual([]);
  });

  test("protects the source database through a directory alias", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "reviews.sqlite");
    new ReviewsDatabase(dbPath).close();
    symlinkSync(dir, join(dir, "alias"), "dir");
    await expect(
      runExport({
        dbPath,
        outputPath: join(dir, "alias", "reviews.sqlite"),
        format: "ndjson",
        overwrite: true,
      }),
    ).rejects.toThrow("must not overwrite the SQLite database");
  });

  test("preserves an existing export if serialization fails", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "reviews.sqlite");
    const outputPath = join(dir, "reviews.json");
    {
      using db = new ReviewsDatabase(dbPath);
      db.upsertBatch(101, [reviewFixture("1", 1000)]);
    }
    {
      using db = new Database(dbPath);
      db.run("UPDATE reviews SET hardware_json = 'bad json'");
    }
    await Bun.write(outputPath, "existing output");
    await expect(
      runExport({ dbPath, outputPath, format: "json", overwrite: true }),
    ).rejects.toThrow();
    expect(await Bun.file(outputPath).text()).toBe("existing output");
    expect(
      readdirSync(dir).filter((name) =>
        name.startsWith(".steam-reviews-export-"),
      ),
    ).toEqual([]);
  });

  test("backfills app names in an existing database and shows cached names in offline stats", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "reviews.sqlite");
    {
      using db = new ReviewsDatabase(dbPath);
      for (const appid of [101, 202, 303, 404]) {
        db.upsertBatch(appid, [reviewFixture("1", 1000)]);
      }
      db.db.run("DROP TABLE apps");
    }

    const requestedAppIds: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: Request) => {
      const appid = new URL(input.url).searchParams.get("appids") ?? "";
      requestedAppIds.push(appid);
      if (appid === "101") {
        const attempts = requestedAppIds.filter((id) => id === appid).length;
        if (attempts === 1) {
          throw Object.assign(
            new TypeError("getaddrinfo EAI_AGAIN store.steampowered.com"),
            { code: "EAI_AGAIN" },
          );
        }
        if (attempts === 2) return new Response(null, { status: 503 });
      }
      if (appid === "404") return new Response(null, { status: 503 });
      return Response.json({
        [appid]:
          appid === "202"
            ? { success: false }
            : { success: true, data: { name: `Game ${appid}` } },
      });
    }) as typeof fetch;

    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await runStats({ dbPath, appid: 101, backfillAppNames: true });
      expect(requestedAppIds).toEqual(["101", "101", "101"]);
      expect(warn).not.toHaveBeenCalled();

      await runStats({ dbPath, backfillAppNames: true });
      expect(requestedAppIds).toEqual([
        "101",
        "101",
        "101",
        "202",
        "303",
        "404",
        "404",
        "404",
      ]);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("Could not look up the name for App 202"),
      );
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("Could not look up the name for App 404"),
      );

      await runStats({ dbPath });
      expect(requestedAppIds).toEqual([
        "101",
        "101",
        "101",
        "202",
        "303",
        "404",
        "404",
        "404",
      ]);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
      globalThis.fetch = originalFetch;
    }

    const result = runCli(dir, "stats");
    expect(result.exitCode).toBe(0);
    const output = result.stdout.toString();
    expect(output).toMatch(/^Game 101 +101 +1 /m);
    expect(output).toMatch(/^- +202 +1 /m);
    expect(output).toMatch(/^Game 303 +303 +1 /m);
    expect(output).toMatch(/^- +404 +1 /m);
  });

  test("shows a consolidated app overview and detailed statistics for one app", () => {
    const dir = createTempDir();
    const appid = 4197610;
    const dbPath = join(dir, "reviews.sqlite");
    const queryKey: ScrapeQueryKey = {
      filter: "recent",
      languages: ["all"],
      reviewType: "all",
      purchaseType: "all",
    };
    {
      using db = new ReviewsDatabase(dbPath);
      db.saveAppName(appid, "図書館 Librarian: Tidy Up the Arcane Library!");
      db.savePage({
        appid,
        queryKey,
        records: [
          reviewFixture("1", 1_777_507_200),
          reviewFixture("2", 1_796_169_600, {
            language: "spanish",
            voted_up: false,
          }),
        ],
        status: "completed",
        totalMatching: 32_681,
      });
      db.saveRefreshPage({
        appid,
        queryKey,
        records: [],
        refreshCursor: "next",
      });
      db.savePage({
        appid,
        queryKey: {
          ...queryKey,
          languages: ["english"],
          reviewType: "positive",
          purchaseType: "steam",
        },
        records: [],
        status: "in_progress",
        nextCursor: "next",
        totalMatching: 4,
      });
      db.upsertBatch(101, [reviewFixture("3", 1_796_169_600)]);
      db.saveAppName(101, "Small Game");
      db.markScrapeCompleted(202, queryKey, 0);
    }
    {
      using db = new Database(dbPath);
      db.run(
        "UPDATE scrape_state SET updated_at = ? WHERE appid = ? AND languages = 'all'",
        [1_796_256_000, appid],
      );
      db.run(
        "UPDATE scrape_state SET updated_at = ? WHERE appid = ? AND languages = 'english'",
        [1_796_083_200, appid],
      );
    }

    const result = runCli(dir, "stats");
    expect(result.exitCode).toBe(0);
    const output = result.stdout.toString();
    expect(output).toContain("3 apps · 3 reviews · 2 apps with fetch records");
    expect(output).toMatch(
      /^App +App ID +Reviews +Positive +Langs +Last review +Last fetch +Fetch status$/m,
    );
    expect(output).toMatch(
      /^図書館 Librarian:.*… +4197610 +2 +50\.0% +2 +2026-12-02 +2026-12-03 +Refresh pending$/m,
    );
    expect(output).toMatch(
      /^Small Game +101 +1 +100\.0% +1 +2026-12-02 +- +No record$/m,
    );
    expect(output).toMatch(
      /^- +202 +0 +- +0 +- +\d{4}-\d{2}-\d{2} +Completed$/m,
    );
    expect(output.indexOf("4197610")).toBeLessThan(
      output.indexOf("Small Game"),
    );
    expect(output.match(/4197610/g)).toHaveLength(1);

    const detailed = runCli(dir, "stats", "--appid", String(appid));
    expect(detailed.exitCode).toBe(0);
    const details = detailed.stdout.toString();
    expect(details).toContain(
      "図書館 Librarian: Tidy Up the Arcane Library! (App ID 4197610)",
    );
    expect(details).toMatch(/^Positive +1 \(50\.0%\)$/m);
    expect(details).toMatch(/^Negative +1 \(50\.0%\)$/m);
    expect(details).toMatch(/^Review dates +2026-04-30 to 2026-12-02$/m);
    expect(details).toMatch(/^english +1 +50\.0%$/m);
    expect(details).toMatch(/^spanish +1 +50\.0%$/m);
    expect(details).toContain(
      "recent · language all · recommendation all · purchase all",
    );
    expect(details).toContain("Completed (refresh pending)");
    expect(details).toMatch(/^ {2}Stored matching +2$/m);
    expect(details).toMatch(/^ {2}Steam estimate +32,681$/m);
    expect(details).toMatch(/^ {2}Pages fetched +1$/m);
    expect(details).toContain(
      "recent · language english · recommendation positive · purchase steam",
    );
    expect(details).toMatch(/^ {2}Status +In progress$/m);
    expect(details).toMatch(/^ {2}Stored matching +1$/m);
    expect(details).toMatch(/^ {2}Steam estimate +4$/m);
    expect(details).not.toContain("Small Game");

    expect(runCli(dir, "stats", "--appid", "101").stdout.toString()).toContain(
      "No fetch records for this app.",
    );
    expect(runCli(dir, "stats", "--appid", "202").stdout.toString()).toMatch(
      /^Stored reviews +0$/m,
    );
    expect(runCli(dir, "stats", "--appid", "303").stdout.toString()).toContain(
      "No reviews or fetch records for App ID 303.",
    );

    const jsonOverview = runCli(dir, "stats", "--format", "json");
    expect(jsonOverview.exitCode).toBe(0);
    expect(JSON.parse(jsonOverview.stdout.toString())).toMatchObject({
      database: dbPath,
      total_reviews: 3,
      apps_with_fetch_records: 2,
      apps: [
        {
          appid,
          total_reviews: 2,
          positive_percentage: 50,
          latest_fetch: { status: "completed", refresh_pending: true },
        },
        {
          appid: 101,
          total_reviews: 1,
          positive_percentage: 100,
          latest_fetch: null,
        },
        {
          appid: 202,
          total_reviews: 0,
          positive_percentage: null,
          latest_fetch: { status: "completed" },
        },
      ],
    });

    const jsonDetails = runCli(
      dir,
      "stats",
      "--appid",
      String(appid),
      "--format",
      "json",
    );
    expect(jsonDetails.exitCode).toBe(0);
    expect(JSON.parse(jsonDetails.stdout.toString())).toMatchObject({
      database: dbPath,
      appid,
      app: {
        appid,
        name: "図書館 Librarian: Tidy Up the Arcane Library!",
        positive_reviews: 1,
        negative_reviews: 1,
        earliest_created: 1_777_507_200,
        latest_created: 1_796_169_600,
        languages: [
          { language: "english", count: 1 },
          { language: "spanish", count: 1 },
        ],
        fetch_queries: [
          {
            languages: ["all"],
            status: "completed",
            refresh_pending: true,
            stored_matching: 2,
            total_matching: 32_681,
          },
          {
            languages: ["english"],
            status: "in_progress",
            refresh_pending: false,
            stored_matching: 1,
            total_matching: 4,
          },
        ],
      },
    });
    const absent = runCli(dir, "stats", "--appid", "303", "--format", "json");
    expect(absent.exitCode).toBe(0);
    expect(JSON.parse(absent.stdout.toString())).toEqual({
      database: dbPath,
      appid: 303,
      app: null,
    });
  });

  test("a changed Steam page leaves the previous cursor and rows intact", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "reviews.sqlite");
    {
      using db = new ReviewsDatabase(dbPath);
      db.db.run("INSERT INTO apps VALUES (999,'Game')");
    }
    const original = globalThis.fetch;
    let calls = 0;
    const failed = {
      response: {
        reviews: [
          reviewFixture("2", 2),
          reviewFixture("3", 3, { future_flag: true }),
        ],
        cursor: "lost",
      },
    };
    globalThis.fetch = (async () =>
      Response.json(
        ++calls === 1
          ? { response: { reviews: [reviewFixture("1", 1)], cursor: "retry" } }
          : failed,
      )) as unknown as typeof fetch;
    const query = {
      filter: "recent",
      languages: ["all"],
      reviewType: "all",
      purchaseType: "all",
    } as const;
    try {
      await expect(
        runFetch({
          ...query,
          languages: ["all"],
          appid: 999,
          dbPath,
          limit: 0,
          delayMs: 0,
          refresh: false,
          fresh: false,
          client: new SteamReviewsClient(undefined, dir),
        }),
      ).rejects.toThrow("future_flag");
      expect(calls).toBe(2);
      using db = new ReviewsDatabase(dbPath);
      expect(db.countReviews()).toBe(1);
      expect(
        db.getScrapeState(999, { ...query, languages: ["all"] })?.next_cursor,
      ).toBe("retry");
      const file = readdirSync(dir).find((name) =>
        name.startsWith("steam-rejected-999-"),
      );
      expect(await Bun.file(join(dir, file ?? "")).json()).toEqual(failed);
    } finally {
      globalThis.fetch = original;
    }
  });

  test("resumes an interrupted fetch from saved cursor and skips when already completed", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "reviews.sqlite");
    const requestedCursors: string[] = [];
    const requestedAppIds: (string | null)[] = [];

    const mockFetch = async (
      input: string | URL | Request,
    ): Promise<Response> => {
      const urlString = input instanceof Request ? input.url : input.toString();
      const url = new URL(urlString);
      if (url.hostname === "store.steampowered.com") {
        requestedAppIds.push(url.searchParams.get("appids"));
        return Response.json({
          999: { success: true, data: { name: "Test Game" } },
        });
      }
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
          { status: 200, headers: { "Content-Type": "application/json" } },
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
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          response: { reviews: [], cursor: "cursor_3", total_matching: 3 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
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
      {
        using db = new ReviewsDatabase(dbPath);
        expect(db.getAppName(999)).toBe("Test Game");
      }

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
      expect(requestedAppIds).toEqual(["999"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test.each([
    [2, "in_progress", "saved"],
    [1, "completed", null],
  ] as const)(
    "resuming an empty cursor with estimate %s leaves scrape state %s",
    async (estimate, status, cursor) => {
      const dbPath = join(createTempDir(), "reviews.sqlite");
      const queryKey: ScrapeQueryKey = {
        filter: "recent",
        languages: ["all"],
        reviewType: "all",
        purchaseType: "all",
      };
      {
        using db = new ReviewsDatabase(dbPath);
        db.savePage({
          appid: 101,
          queryKey,
          records: [reviewFixture("stored", 100)],
          status: "in_progress",
          nextCursor: "saved",
          totalMatching: estimate,
        });
      }

      const client = new SteamReviewsClient();
      spyOn(client, "iteratePages").mockImplementation(
        async function* (options) {
          expect(options.initialCursor).toBe("saved");
          yield* [];
        },
      );
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const result = await runFetch({
          ...queryKey,
          appid: 101,
          dbPath,
          delayMs: 0,
          limit: 0,
          refresh: false,
          fresh: false,
          client,
        });
        expect(result.pagesFetched).toBe(0);
        using db = new ReviewsDatabase(dbPath);
        expect(db.getScrapeState(101, queryKey)).toMatchObject({
          status,
          next_cursor: cursor,
        });
        expect(warn).toHaveBeenCalledTimes(estimate > 1 ? 1 : 0);
      } finally {
        warn.mockRestore();
      }
    },
  );

  test("calculates ETA from a rolling five-page window using immutable progress state", () => {
    const options = { refresh: false, limit: 0 };
    const plan = { trackStored: false, savedEstimate: 10 };
    const batch = {
      inserted: 1,
      updated: 0,
      unchanged: 0,
      updatedTimestampCount: 0,
    };
    let progress = createProgressState(0, 0);
    let run = createFetchRun();
    const messages: string[] = [];

    for (const [index, now] of [
      10000, 11000, 12000, 13000, 14000, 15000,
    ].entries()) {
      const page = {
        pageNumber: index + 1,
        cursor: String(index),
        nextCursor: String(index + 1),
        reviews: [reviewFixture(String(index), 100)],
        fetchedCount: 1,
        totalMatching: index === 0 ? 10 : undefined,
      };
      const previous = progress;
      const snapshot = structuredClone(previous);
      run = recordPage(run, page, batch, false);
      const update = calculateProgress(previous, {
        options,
        plan,
        page,
        batch,
        run,
        completed: run.totalYielded,
        now,
        isLastPageFromApi: false,
        interrupted: false,
      });
      expect(previous).toEqual(snapshot);
      progress = update.state;
      messages.push(...update.messages);
    }

    expect(messages).toHaveLength(6);
    expect(messages[3]).not.toContain("ETA");
    expect(messages[4]).toContain("ETA ~14s");
    expect(messages[5]).toContain("ETA ~4s");
    expect(progress.samples).toHaveLength(6);
  });

  test.each([
    ["resume", "10 stored (~50.0%)"],
    ["fresh", "5 scanned this run (~25.0%)"],
    ["limit", "5 fetched this run (45.5%)"],
    ["refresh", "s elapsed"],
    ["no estimate", "10 stored"],
  ])("reports progress and ETA for %s", async (mode, pageFiveProgress) => {
    const dbPath = join(createTempDir(), "reviews.sqlite");
    const queryKey: ScrapeQueryKey = {
      filter: "recent",
      languages: ["english"],
      reviewType: "positive",
      purchaseType: "steam",
    };
    const storedReviews = Array.from({ length: 5 }, (_, index) =>
      reviewFixture(`stored-${index}`, 100),
    );
    const estimate = mode === "no estimate" ? undefined : 20;
    {
      using db = new ReviewsDatabase(dbPath);
      db.saveAppName(101, "Test Game");
      db.savePage({
        appid: 101,
        queryKey,
        records: storedReviews,
        status: "in_progress",
        nextCursor: "saved",
        totalMatching: estimate,
      });
      db.upsertBatch(101, [
        reviewFixture("other-language", 100, { language: "spanish" }),
        reviewFixture("negative", 100, { voted_up: false }),
        reviewFixture("other-purchase", 100, { steam_purchase: false }),
      ]);
    }

    const client = new SteamReviewsClient();
    const incoming = [
      ...Array.from({ length: 5 }, (_, index) =>
        reviewFixture(`new-${index}`, 200),
      ),
      ...storedReviews,
      reviewFixture("last", 100),
    ];
    spyOn(client, "iteratePages").mockImplementation(async function* () {
      let pageNumber = 0;
      for (const review of incoming) {
        pageNumber++;
        yield {
          pageNumber,
          cursor: String(pageNumber),
          nextCursor:
            pageNumber < incoming.length ? String(pageNumber + 1) : undefined,
          reviews: [review],
          fetchedCount: 1,
        };
      }
    });

    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await runFetch({
        ...queryKey,
        appid: 101,
        dbPath,
        delayMs: 0,
        limit: mode === "limit" ? 11 : 0,
        refresh: mode === "refresh",
        fresh: mode === "fresh",
        client,
      });
      const pages = log.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.startsWith("[Page "));
      expect(pages[0]).not.toContain("ETA");
      expect(pages[4]).toContain(pageFiveProgress);
      if (mode === "refresh" || mode === "no estimate") {
        expect(pages.join("\n")).not.toContain("ETA");
      } else {
        expect(pages[4]).toMatch(/ETA ~\d+/);
        expect(pages.at(-1)).not.toContain("ETA");
      }
      if (mode === "resume") {
        expect(pages[0]).toContain("6 stored (~30.0%)");
        expect(pages[9]).toContain("10 stored (~50.0%)");
        expect(pages[9]).not.toContain("ETA");
      }
    } finally {
      log.mockRestore();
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
        records: [reviewFixture("r2", 200), reviewFixture("r1", 100)],
        status: "completed",
      });
    }

    const requestedCursors: string[] = [];
    const mockFetch = async (
      input: string | URL | Request,
    ): Promise<Response> => {
      const urlString = input instanceof Request ? input.url : input.toString();
      const url = new URL(urlString);
      if (url.hostname === "store.steampowered.com")
        return new Response(null, { status: 503 });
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
          { status: 200, headers: { "Content-Type": "application/json" } },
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
          { status: 200, headers: { "Content-Type": "application/json" } },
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
        }),
      ).rejects.toThrow(
        "--refresh is only supported with chronological filters",
      );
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

    const r1 = reviewFixture("10", 1000, {
      language: "english",
      voted_up: true,
      developer_response: "Thanks",
    });
    const r2 = reviewFixture("11", 900, {
      language: "spanish",
      voted_up: false,
    });
    const r3 = reviewFixture("20", 800, {
      language: "english",
      voted_up: false,
    });

    await Bun.write(ndjsonIn, `${JSON.stringify(r1)}\n${JSON.stringify(r2)}\n`);
    await Bun.write(jsonIn, JSON.stringify([r3], null, 2));

    const importNdjson = await runImport({
      dbPath,
      inputPath: ndjsonIn,
      appid: 751780,
    });
    expect(importNdjson).toMatchObject({
      totalParsed: 2,
      inserted: 2,
      skipped: 0,
    });

    const importJson = await runImport({
      dbPath,
      inputPath: jsonIn,
      appid: 690040,
    });
    expect(importJson).toMatchObject({
      totalParsed: 1,
      inserted: 1,
      skipped: 0,
    });

    // Re-importing is idempotent
    const reimport = await runImport({
      dbPath,
      inputPath: ndjsonIn,
      appid: 751780,
    });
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
    expect(JSON.parse(ndjsonLines[0] ?? "").developer_response).toBe("Thanks");

    // Export all apps as valid JSON array with embedded appid and round-trip into a fresh DB
    const exportJson = await runExport({
      dbPath,
      outputPath: jsonOut,
      format: "json",
    });
    expect(exportJson.exportedCount).toBe(3);

    const parsedArray = (await Bun.file(jsonOut).json()) as Array<{
      appid?: number;
      recommendationid: string;
    }>;
    expect(
      parsedArray.map((item) => [item.appid, item.recommendationid]),
    ).toEqual([
      [690040, "20"],
      [751780, "10"],
      [751780, "11"],
    ]);

    const roundTripDbPath = join(dir, "roundtrip.sqlite");
    const roundTripImport = await runImport({
      dbPath: roundTripDbPath,
      inputPath: jsonOut,
    });
    expect(roundTripImport).toMatchObject({
      totalParsed: 3,
      inserted: 3,
      skipped: 0,
    });
    {
      using rtDb = new ReviewsDatabase(roundTripDbPath);
      expect(rtDb.countReviews(690040)).toBe(1);
      expect(rtDb.countReviews(751780)).toBe(2);
    }

    // Export refuses to overwrite the active SQLite database or its WAL sidecar
    await expect(
      runExport({ dbPath, outputPath: dbPath, format: "ndjson" }),
    ).rejects.toThrow("must not overwrite the SQLite database");
    await expect(
      runExport({ dbPath, outputPath: `${dbPath}-wal`, format: "json" }),
    ).rejects.toThrow("must not overwrite the SQLite database");
  });

  test("commits first page on AbortController interruption and resumes on next run", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "reviews.sqlite");
    const controller = new AbortController();
    const requestedCursors: string[] = [];

    const mockFetch = async (
      input: string | URL | Request,
    ): Promise<Response> => {
      const urlString = input instanceof Request ? input.url : input.toString();
      const url = new URL(urlString);
      if (url.hostname === "store.steampowered.com")
        return new Response(null, { status: 503 });
      const payload = JSON.parse(url.searchParams.get("input_json") ?? "{}");
      const cursor = payload.cursor ?? "*";
      requestedCursors.push(cursor);

      if (cursor === "*") {
        // Trigger Ctrl+C equivalent while page 1 is in-flight
        controller.abort();
        return new Response(
          JSON.stringify({
            response: {
              reviews: [reviewFixture("a2", 200)],
              cursor: "cursor_page_2",
              total_matching: 2,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (cursor === "cursor_page_2") {
        return new Response(
          JSON.stringify({
            response: {
              reviews: [reviewFixture("a1", 100)],
              cursor: "cursor_page_2",
              total_matching: 2,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({ response: { reviews: [], cursor: "cursor_end" } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    try {
      const client = new SteamReviewsClient();
      const interruptedRun = await runFetch({
        appid: 888,
        dbPath,
        limit: 0,
        filter: "recent",
        languages: ["all"],
        reviewType: "all",
        purchaseType: "all",
        delayMs: 0,
        refresh: false,
        fresh: false,
        signal: controller.signal,
        client,
      });

      expect(interruptedRun.interrupted).toBe(true);
      expect(interruptedRun.inserted).toBe(1);
      expect(interruptedRun.totalInDbForApp).toBe(1);
      expect(requestedCursors).toEqual(["*"]);

      const resumedRun = await runFetch({
        appid: 888,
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

      expect(resumedRun.interrupted).toBe(false);
      expect(resumedRun.inserted).toBe(1);
      expect(resumedRun.totalInDbForApp).toBe(2);
      expect(requestedCursors).toEqual(["*", "cursor_page_2"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("resumes an interrupted partial refresh without stranding newer unseen reviews", async () => {
    const dir = createTempDir();
    const dbPath = join(dir, "reviews.sqlite");

    // Seed old review r1
    {
      using db = new ReviewsDatabase(dbPath);
      db.savePage({
        appid: 600,
        queryKey: {
          filter: "recent",
          languages: ["all"],
          reviewType: "all",
          purchaseType: "all",
        },
        records: [reviewFixture("r1", 100)],
        status: "completed",
      });
    }

    const controller = new AbortController();
    const requestedCursors: string[] = [];

    const mockFetch = async (
      input: string | URL | Request,
    ): Promise<Response> => {
      const urlString = input instanceof Request ? input.url : input.toString();
      const url = new URL(urlString);
      if (url.hostname === "store.steampowered.com")
        return new Response(null, { status: 503 });
      const payload = JSON.parse(url.searchParams.get("input_json") ?? "{}");
      const cursor = payload.cursor ?? "*";
      requestedCursors.push(cursor);

      if (cursor === "*") {
        controller.abort();
        return new Response(
          JSON.stringify({
            response: {
              reviews: [reviewFixture("r3", 300)],
              cursor: "refresh_2",
              total_matching: 3,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (cursor === "refresh_2") {
        return new Response(
          JSON.stringify({
            response: {
              reviews: [reviewFixture("r2", 200)],
              cursor: "refresh_3",
              total_matching: 3,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          response: {
            reviews: [reviewFixture("r1", 100)],
            cursor: "refresh_4",
            total_matching: 3,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    try {
      const client = new SteamReviewsClient();

      // Refresh run 1 interrupted after committing page 1 (r3)
      const partial = await runFetch({
        appid: 600,
        dbPath,
        limit: 0,
        filter: "recent",
        languages: ["all"],
        reviewType: "all",
        purchaseType: "all",
        delayMs: 0,
        refresh: true,
        fresh: false,
        signal: controller.signal,
        client,
      });

      expect(partial.interrupted).toBe(true);
      expect(partial.inserted).toBe(1);

      // Refresh run 2 resumes at refresh_2 (fetches r2, stops at r1) instead of stalling on r3
      const resumed = await runFetch({
        appid: 600,
        dbPath,
        limit: 0,
        filter: "recent",
        languages: ["all"],
        reviewType: "all",
        purchaseType: "all",
        delayMs: 0,
        refresh: true,
        fresh: false,
        client,
      });

      expect(resumed.inserted).toBe(1);
      expect(resumed.stoppedEarlyOnRefresh).toBe(true);
      expect(resumed.totalInDbForApp).toBe(3);
      expect(requestedCursors).toEqual(["*", "refresh_2", "refresh_3"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("validates numeric CLI helpers and safely formats out-of-range timestamps", () => {
    expect(parseNonNegativeInt("0", "--limit")).toBe(0);
    expect(parseNonNegativeInt("500", "--limit")).toBe(500);
    expect(() => parseNonNegativeInt("abc", "--limit")).toThrow(
      "non-negative integer",
    );
    expect(() => parseNonNegativeInt("-10", "--delay")).toThrow(
      "non-negative integer",
    );
    expect(() => parseNonNegativeInt("", "--limit")).toThrow(
      "non-negative integer",
    );

    expect(tryParseAppId("3263320")).toBe(3263320);
    expect(tryParseAppId(3263320)).toBe(3263320);
    expect(tryParseAppId(0)).toBeUndefined();
    expect(tryParseAppId("abc")).toBeUndefined();

    expect(readBooleanFlag(undefined, "--overwrite")).toBe(false);
    expect(readBooleanFlag(true, "--overwrite")).toBe(true);
    expect(() => readBooleanFlag("yes", "--overwrite")).toThrow(
      "--overwrite does not accept a value",
    );

    expect(parseExportFormat("JSON")).toBe("json");
    expect(parseExportFormat("ndjson")).toBe("ndjson");
    expect(() => parseExportFormat(123)).toThrow("Invalid --format");

    expect(formatEpochDate(1700000000)).toBe("2023-11-14");
    expect(formatEpochDate(null)).toBe("-");
    expect(formatEpochDate(8640000000001)).toBe("-");

    expect(inferAppIdFromPath("reviews-751780.ndjson")).toBe(751780);
    expect(inferAppIdFromPath("/tmp/data/reviews-690040.json")).toBe(690040);
    expect(inferAppIdFromPath("custom-export.ndjson")).toBeUndefined();
  });
});
