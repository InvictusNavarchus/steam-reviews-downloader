import { describe, expect, test } from "bun:test";
import {
  buildQuerySignature,
  ReviewsDatabase,
  type ScrapeQueryKey,
} from "../src/db.ts";
import { reviewSchema } from "../src/review-schema.ts";

function makeRecord(overrides: Record<string, unknown> = {}) {
  return reviewSchema.parse({
    recommendationid: "1001",
    author: {
      steamid: "76561198000000001",
      num_reviews: 5,
      playtime_forever: 240,
      playtime_last_two_weeks: 30,
      playtime_at_review: 180,
      deck_playtime_at_review: 0,
      last_played: 1700000000,
    },
    language: "english",
    review: "Amazing ocean puzzle game with relaxing music.",
    timestamp_created: 1700000100,
    timestamp_updated: 1700000100,
    voted_up: true,
    votes_up: 3,
    votes_funny: 1,
    weighted_vote_score: 0.65,
    comment_count: 0,
    steam_purchase: true,
    received_for_free: false,
    written_during_early_access: false,
    primarily_steam_deck: false,
    refunded: false,
    ...overrides,
  });
}

const DEFAULT_QUERY: ScrapeQueryKey = {
  filter: "recent",
  languages: ["all"],
  reviewType: "all",
  purchaseType: "all",
};

describe("ReviewsDatabase", () => {
  test("atomically saves pages, tracks resume cursor, and supports fresh reset", () => {
    using store = new ReviewsDatabase(":memory:");

    const page1 = store.savePage({
      appid: 3263320,
      queryKey: DEFAULT_QUERY,
      records: [
        makeRecord({ recommendationid: "1", timestamp_created: 1700000200 }),
        makeRecord({ recommendationid: "2", timestamp_created: 1700000100 }),
      ],
      nextCursor: "cursor_page_2",
      status: "in_progress",
      totalMatching: 4,
      querySummary: {
        num_reviews: 2,
        total_reviews: 4,
        review_score_desc: "Positive",
      },
    });

    expect(page1).toEqual({
      inserted: 2,
      updated: 0,
      unchanged: 0,
      updatedTimestampCount: 0,
    });

    const state1 = store.getScrapeState(3263320, DEFAULT_QUERY);
    expect(state1?.status).toBe("in_progress");
    expect(state1?.next_cursor).toBe("cursor_page_2");
    expect(state1?.pages_fetched).toBe(1);
    expect(state1?.total_matching).toBe(4);

    // Simulate overlapping review id "2" on resumed page 2
    const page2 = store.savePage({
      appid: 3263320,
      queryKey: DEFAULT_QUERY,
      records: [
        makeRecord({ recommendationid: "2", timestamp_created: 1700000100 }),
        makeRecord({ recommendationid: "3", timestamp_created: 1700000050 }),
      ],
      nextCursor: undefined,
      status: "completed",
      totalMatching: 4,
    });

    expect(page2.inserted).toBe(1);
    expect(page2.unchanged).toBe(1);
    expect(store.countReviews(3263320)).toBe(3);

    const state2 = store.getScrapeState(3263320, DEFAULT_QUERY);
    expect(state2?.status).toBe("completed");
    expect(state2?.next_cursor).toBeNull();
    expect(state2?.pages_fetched).toBe(2);

    store.resetScrapeState(3263320, DEFAULT_QUERY);
    expect(store.getScrapeState(3263320, DEFAULT_QUERY)).toBeNull();
    // Reviews remain safely stored even when scrape state is reset
    expect(store.countReviews(3263320)).toBe(3);
  });

  test("distinguishes new, edited, and unchanged reviews for refresh early-stop logic", () => {
    using store = new ReviewsDatabase(":memory:");

    store.upsertBatch(751780, [
      makeRecord({
        recommendationid: "r1",
        timestamp_updated: 1700000100,
        review: "Initial impression",
      }),
      makeRecord({
        recommendationid: "r2",
        timestamp_updated: 1700000050,
        review: "Old review",
      }),
    ]);

    // Refresh page with one brand new review and one edited review
    const refresh1 = store.upsertBatch(751780, [
      makeRecord({
        recommendationid: "r3",
        timestamp_updated: 1700000300,
        review: "Brand new review",
      }),
      makeRecord({
        recommendationid: "r1",
        timestamp_updated: 1700000250,
        review: "Edited impression after patch",
      }),
    ]);

    expect(refresh1.inserted).toBe(1);
    expect(refresh1.updated).toBe(1);
    expect(refresh1.updatedTimestampCount).toBe(1);
    expect(refresh1.unchanged).toBe(0);

    // Refresh page with only already-seen unchanged reviews -> triggers early stop
    const refresh2 = store.upsertBatch(751780, [
      makeRecord({
        recommendationid: "r2",
        timestamp_updated: 1700000050,
        review: "Old review",
      }),
    ]);

    expect(refresh2.inserted).toBe(0);
    expect(refresh2.updatedTimestampCount).toBe(0);
    expect(refresh2.unchanged).toBe(1);
  });

  test("exports typed reviews from columns and preserves omitted fields and explicit zeros", () => {
    using store = new ReviewsDatabase(":memory:");
    expect(
      store.db
        .query(
          "SELECT 1 FROM pragma_table_info('reviews') WHERE name='raw_json'",
        )
        .get(),
    ).toBeNull();
    const record = makeRecord({
      author: {
        steamid: "76561198000000001",
        playtime_forever: 0,
        playtime_last_two_weeks: 0,
        deck_playtime_at_review: 0,
        last_played: 0,
      },
      developer_response: "",
      timestamp_dev_responded: 0,
      hardware: { system_ram: "8192", vram_size: 4096 },
      voted_up: false,
      received_for_free: true,
      written_during_early_access: true,
      primarily_steam_deck: true,
      refunded: true,
    });
    store.upsertBatch(42, [record]);
    const [serialized] = store.iterateRawJson();
    expect(JSON.parse(serialized ?? "null")).toStrictEqual(record);
  });

  test("keeps FTS5 index synchronized across inserts, upsert updates, and deletes", () => {
    using store = new ReviewsDatabase(":memory:");

    store.upsertBatch(100, [
      makeRecord({
        recommendationid: "fts-1",
        review: "Frequent vulkan crash during boss fight",
        developer_response: "We fixed the vulkan shader bug in patch 1.2",
      }),
      makeRecord({
        recommendationid: "fts-2",
        review: "Smooth performance on Steam Deck",
      }),
    ]);

    expect(
      store
        .searchReviews("vulkan", { appid: 100 })
        .map((r) => r.recommendationid),
    ).toEqual(["fts-1"]);
    // Verify developer_response-only token is indexed
    expect(
      store
        .searchReviews("shader", { appid: 100 })
        .map((r) => r.recommendationid),
    ).toEqual(["fts-1"]);

    // Update review text via upsert -> old token removed, new token searchable
    store.upsertBatch(100, [
      makeRecord({
        recommendationid: "fts-1",
        timestamp_updated: 1700000999,
        review: "Patch completely resolved stability issues",
        developer_response: "Thanks for updating your review!",
      }),
    ]);

    expect(store.searchReviews("vulkan", { appid: 100 })).toEqual([]);
    expect(
      store
        .searchReviews("stability", { appid: 100 })
        .map((r) => r.recommendationid),
    ).toEqual(["fts-1"]);

    // Delete row -> removed from FTS5 cleanly
    store.db.run(
      "DELETE FROM reviews WHERE appid = ? AND recommendationid = ?",
      [100, "fts-1"],
    );
    expect(store.searchReviews("stability", { appid: 100 })).toEqual([]);
    expect(
      store
        .searchReviews("Deck", { appid: 100 })
        .map((r) => r.recommendationid),
    ).toEqual(["fts-2"]);
  });

  test("filters serialized reviews by appid, language, reviewType, and limit", () => {
    using store = new ReviewsDatabase(":memory:");

    store.upsertBatch(10, [
      makeRecord({
        recommendationid: "a",
        language: "english",
        voted_up: true,
        timestamp_created: 300,
      }),
      makeRecord({
        recommendationid: "b",
        language: "english",
        voted_up: false,
        timestamp_created: 200,
      }),
      makeRecord({
        recommendationid: "c",
        language: "russian",
        voted_up: false,
        timestamp_created: 100,
      }),
    ]);
    store.upsertBatch(20, [
      makeRecord({
        recommendationid: "d",
        language: "english",
        voted_up: false,
        timestamp_created: 400,
      }),
    ]);

    const filtered = Array.from(
      store.iterateRawJson({
        appid: 10,
        language: "english",
        reviewType: "negative",
      }),
    ).map((s) => JSON.parse(s).recommendationid);

    expect(filtered).toEqual(["b"]);

    const limited = Array.from(store.iterateRawJson({ limit: 2 }));
    expect(limited.length).toBe(2);

    const stats = store.getAppStats();
    expect(stats.length).toBe(2);
    expect(stats[0]).toMatchObject({
      appid: 10,
      total_reviews: 3,
      positive_reviews: 1,
      negative_reviews: 2,
      languages_count: 2,
    });
  });

  test("canonicalizes query signatures", () => {
    const sig1 = buildQuerySignature({
      filter: "recent",
      languages: ["schinese", "English"],
      reviewType: "all",
      purchaseType: "steam",
    });
    const sig2 = buildQuerySignature({
      filter: "recent",
      languages: ["english", "schinese"],
      reviewType: "all",
      purchaseType: "steam",
    });
    expect(sig1).toBe(sig2);
  });

  test("preserves newer stored review when an older copy is upserted, while allowing equal-timestamp metadata updates", () => {
    using store = new ReviewsDatabase(":memory:");

    store.upsertBatch(751780, [
      makeRecord({
        recommendationid: "rev-1",
        timestamp_updated: 200,
        review: "Updated newer review text",
        votes_up: 10,
      }),
    ]);

    // Strictly older incoming copy must NOT overwrite stored row or FTS index
    const staleResult = store.upsertBatch(751780, [
      makeRecord({
        recommendationid: "rev-1",
        timestamp_updated: 100,
        review: "Stale archived review text",
        votes_up: 1,
      }),
    ]);

    expect(staleResult).toEqual({
      inserted: 0,
      updated: 0,
      unchanged: 1,
      updatedTimestampCount: 0,
    });

    const storedAfterStale = store.db
      .query<
        {
          review: string;
          timestamp_updated: number;
          votes_up: number;
        },
        [number, string]
      >(
        "SELECT review, timestamp_updated, votes_up FROM reviews WHERE appid = ? AND recommendationid = ?",
      )
      .get(751780, "rev-1");

    expect(storedAfterStale?.review).toBe("Updated newer review text");
    expect(storedAfterStale?.timestamp_updated).toBe(200);
    expect(storedAfterStale?.votes_up).toBe(10);
    expect(
      JSON.parse(Array.from(store.iterateRawJson())[0] ?? "null").review,
    ).toBe("Updated newer review text");
    expect(store.searchReviews("Stale", { appid: 751780 })).toEqual([]);
    expect(
      store
        .searchReviews("Updated", { appid: 751780 })
        .map((r) => r.recommendationid),
    ).toEqual(["rev-1"]);

    // Equal-timestamp refresh DOES update mutable metadata such as votes_up
    store.upsertBatch(751780, [
      makeRecord({
        recommendationid: "rev-1",
        timestamp_updated: 200,
        review: "Updated newer review text",
        votes_up: 25,
      }),
    ]);

    const storedAfterEqual = store.db
      .query<{ votes_up: number }, [number, string]>(
        "SELECT votes_up FROM reviews WHERE appid = ? AND recommendationid = ?",
      )
      .get(751780, "rev-1");
    expect(storedAfterEqual?.votes_up).toBe(25);
  });

  test("rolls back both review writes and scrape_state when savePage fails mid-transaction", () => {
    using store = new ReviewsDatabase(":memory:");

    // Install a failing trigger on the second review to force mid-transaction failure
    store.db.run(`
      CREATE TRIGGER fail_on_poison BEFORE INSERT ON reviews
      WHEN new.recommendationid = 'poison'
      BEGIN
        SELECT RAISE(ABORT, 'simulated failure');
      END;
    `);

    expect(() =>
      store.savePage({
        appid: 42,
        queryKey: DEFAULT_QUERY,
        records: [
          makeRecord({ recommendationid: "good-before-poison" }),
          makeRecord({ recommendationid: "poison" }),
        ],
        nextCursor: "cursor_after_poison",
        status: "in_progress",
      }),
    ).toThrow("simulated failure");

    expect(store.countReviews(42)).toBe(0);
    expect(store.getScrapeState(42, DEFAULT_QUERY)).toBeNull();
  });

  test("tracks refresh_cursor atomically without clobbering historical scrape_state and supports query-scoped counts", () => {
    using store = new ReviewsDatabase(":memory:");

    store.savePage({
      appid: 77,
      queryKey: DEFAULT_QUERY,
      records: [
        makeRecord({
          recommendationid: "h1",
          language: "english",
          voted_up: true,
          steam_purchase: true,
        }),
        makeRecord({
          recommendationid: "h2",
          language: "russian",
          voted_up: false,
          steam_purchase: false,
        }),
      ],
      nextCursor: "hist_cursor_2",
      status: "in_progress",
    });

    store.saveRefreshPage({
      appid: 77,
      queryKey: DEFAULT_QUERY,
      records: [
        makeRecord({
          recommendationid: "new-1",
          language: "english",
          voted_up: false,
          steam_purchase: true,
        }),
      ],
      refreshCursor: "refresh_page_2",
    });

    const stateAfterRefreshPage = store.getScrapeState(77, DEFAULT_QUERY);
    expect(stateAfterRefreshPage?.status).toBe("in_progress");
    expect(stateAfterRefreshPage?.next_cursor).toBe("hist_cursor_2");
    expect(stateAfterRefreshPage?.refresh_cursor).toBe("refresh_page_2");

    store.clearRefreshCursor(77, DEFAULT_QUERY);
    expect(store.getScrapeState(77, DEFAULT_QUERY)?.refresh_cursor).toBeNull();

    // Query-scoped counts match language, sentiment, and purchase filters
    expect(
      store.countReviewsForQuery(77, {
        filter: "recent",
        languages: ["russian"],
        reviewType: "all",
        purchaseType: "all",
      }),
    ).toBe(1);
    expect(
      store.countReviewsForQuery(77, {
        filter: "recent",
        languages: ["english"],
        reviewType: "negative",
        purchaseType: "steam",
      }),
    ).toBe(1);
  });
});
