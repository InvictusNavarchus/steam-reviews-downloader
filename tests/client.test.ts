import { describe, expect, test } from "bun:test";
import { parseReviewRecord, SteamReviewsClient } from "../src/client.ts";
import { EUserReviewsAppReviewsFilter } from "../src/enums.ts";
import { getAppReviewsResponseSchema, reviewSchema } from "../src/types.ts";

describe("Steam Reviews Schema Validation", () => {
  test("successfully validates a full review object", () => {
    const rawReview = {
      recommendationid: "198648977",
      author: {
        steamid: "76561198360974676",
        num_reviews: 12,
        playtime_forever: 348,
        playtime_last_two_weeks: 45,
        playtime_at_review: 180,
        deck_playtime_at_review: 0,
        last_played: 1720000000,
      },
      language: "english",
      review: "Great co-op game to play with friends!",
      timestamp_created: 1719800000,
      timestamp_updated: 1719800000,
      voted_up: true,
      votes_up: 14,
      votes_funny: 7,
      weighted_vote_score: 0.85,
      comment_count: 1,
      steam_purchase: true,
      received_for_free: false,
      written_during_early_access: false,
      primarily_steam_deck: false,
      refunded: false,
      hardware: {
        os: "Windows 11",
        cpu_name: "AMD Ryzen 7 7800X3D",
        adapter_description: "NVIDIA GeForce RTX 4080",
        system_ram: 32768,
        vram_size: 16384,
      },
    };

    const parsed = reviewSchema.parse(rawReview);
    expect(parsed.recommendationid).toBe("198648977");
    expect(parsed.author.steamid).toBe("76561198360974676");
    expect(parsed.voted_up).toBe(true);
    expect(parsed.votes_up).toBe(14);
    expect(parsed.hardware?.cpu_name).toBe("AMD Ryzen 7 7800X3D");
  });

  test("handles numeric recommendationid and steamid via coercion", () => {
    const rawReview = {
      recommendationid: 123456789,
      author: {
        steamid: 987654321,
        playtime_forever: 100,
        playtime_at_review: 50,
      },
      language: "english",
      review: "Decent game",
      timestamp_created: 1700000000,
      timestamp_updated: 1700000000,
      voted_up: false,
      votes_up: 0,
      votes_funny: 0,
      weighted_vote_score: 0,
      comment_count: 0,
      steam_purchase: false,
      received_for_free: false,
      written_during_early_access: false,
    };

    const parsed = reviewSchema.parse(rawReview);
    expect(parsed.recommendationid).toBe("123456789");
    expect(parsed.author.steamid).toBe("987654321");
  });

  test("validates full GetAppReviewsResponse structure", () => {
    const rawResponse = {
      response: {
        query_summary: {
          num_reviews: 2,
          review_score: 8,
          review_score_desc: "Very Positive",
          total_positive: 150,
          total_negative: 10,
          total_reviews: 160,
        },
        reviews: [
          {
            recommendationid: "1",
            author: { steamid: "100", playtime_forever: 10, playtime_at_review: 5 },
            language: "english",
            review: "Nice",
            timestamp_created: 1700000000,
            timestamp_updated: 1700000000,
            voted_up: true,
            votes_up: 2,
            votes_funny: 0,
            weighted_vote_score: 0.5,
            comment_count: 0,
            steam_purchase: true,
            received_for_free: false,
            written_during_early_access: false,
          },
        ],
        cursor: "cursor_page_2",
        total_matching: 160,
      },
    };

    const parsed = getAppReviewsResponseSchema.parse(rawResponse);
    expect(parsed.response.reviews.length).toBe(1);
    expect(parsed.response.cursor).toBe("cursor_page_2");
    expect(parsed.response.query_summary?.review_score_desc).toBe("Very Positive");
  });

  test("preserves unknown fields from Steam API via looseObject", () => {
    const rawReview = {
      recommendationid: "555",
      author: {
        steamid: "777",
        playtime_forever: 60,
        playtime_at_review: 30,
        new_author_badge: "veteran",
      },
      language: "english",
      review: "Good stuff",
      timestamp_created: 1700000000,
      timestamp_updated: 1700000000,
      voted_up: true,
      future_valve_field: { tier: "gold" },
    };

    const parsed = reviewSchema.parse(rawReview) as Record<string, unknown>;
    expect(parsed.future_valve_field).toEqual({ tier: "gold" });
    expect((parsed.author as Record<string, unknown>).new_author_badge).toBe("veteran");
  });

  test("parseReviewRecord preserves raw payload when a single review is malformed", () => {
    const malformed = {
      recommendationid: "999",
      author: null,
      voted_up: "not-a-boolean",
      review: "Still worth saving raw",
    };

    const record = parseReviewRecord(malformed);
    expect(record).not.toBeNull();
    expect(record?.recommendationid).toBe("999");
    expect(record?.review).toBeUndefined();
    expect(record?.validationWarning).toBeTruthy();
    expect(record?.raw).toEqual(malformed);

    expect(parseReviewRecord({ review: "no id" })).toBeNull();
    expect(parseReviewRecord({ recommendationid: "", author: { steamid: "1" }, timestamp_created: 1, timestamp_updated: 1, voted_up: true })).toBeNull();
    expect(parseReviewRecord({ recommendationid: "   ", author: { steamid: "1" }, timestamp_created: 1, timestamp_updated: 1, voted_up: true })).toBeNull();
    expect(parseReviewRecord("not-an-object")).toBeNull();

    // Negative count fails strict schema but fallback preserves raw payload
    const negativePlaytime = {
      recommendationid: "neg-1",
      author: { steamid: "1", playtime_forever: -1, playtime_at_review: 0 },
      language: "english",
      review: "Edge case",
      timestamp_created: 1700000000,
      timestamp_updated: 1700000000,
      voted_up: true,
    };
    expect(reviewSchema.safeParse(negativePlaytime).success).toBe(false);
    const fallbackNeg = parseReviewRecord(negativePlaytime);
    expect(fallbackNeg?.recommendationid).toBe("neg-1");
    expect(fallbackNeg?.review).toBeUndefined();
    expect(fallbackNeg?.raw).toEqual(negativePlaytime);
  });
});

describe("SteamReviewsClient Pagination Logic", () => {
  test("paginates through multiple pages until target limit is reached", async () => {
    let callCount = 0;

    // Custom mock fetch to simulate Steam API responses with pagination
    const mockFetch = async (input: string | URL | Request): Promise<Response> => {
      callCount++;
      const urlString = input instanceof Request ? input.url : input.toString();
      const url = new URL(urlString);
      const inputJson = JSON.parse(url.searchParams.get("input_json") ?? "{}");
      const cursor = inputJson.cursor ?? "*";

      if (cursor === "*") {
        return new Response(
          JSON.stringify({
            response: {
              reviews: [
                {
                  recommendationid: "rev-1",
                  author: { steamid: "user-1", playtime_forever: 120, playtime_at_review: 60 },
                  language: "english",
                  review: "Review 1",
                  timestamp_created: 1700000001,
                  timestamp_updated: 1700000001,
                  voted_up: true,
                  votes_up: 5,
                  votes_funny: 0,
                  weighted_vote_score: 0.5,
                  comment_count: 0,
                  steam_purchase: true,
                  received_for_free: false,
                  written_during_early_access: false,
                },
                {
                  recommendationid: "rev-2",
                  author: { steamid: "user-2", playtime_forever: 80, playtime_at_review: 40 },
                  language: "english",
                  review: "Review 2",
                  timestamp_created: 1700000002,
                  timestamp_updated: 1700000002,
                  voted_up: false,
                  votes_up: 1,
                  votes_funny: 2,
                  weighted_vote_score: 0.3,
                  comment_count: 1,
                  steam_purchase: true,
                  received_for_free: false,
                  written_during_early_access: false,
                },
              ],
              cursor: "cursor_page_2",
              total_matching: 3,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (cursor === "cursor_page_2") {
        return new Response(
          JSON.stringify({
            response: {
              reviews: [
                {
                  recommendationid: "rev-3",
                  author: { steamid: "user-3", playtime_forever: 200, playtime_at_review: 150 },
                  language: "english",
                  review: "Review 3",
                  timestamp_created: 1700000003,
                  timestamp_updated: 1700000003,
                  voted_up: true,
                  votes_up: 10,
                  votes_funny: 0,
                  weighted_vote_score: 0.8,
                  comment_count: 0,
                  steam_purchase: true,
                  received_for_free: false,
                  written_during_early_access: false,
                },
              ],
              cursor: "cursor_page_3",
              total_matching: 3,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      // Empty page
      return new Response(
        JSON.stringify({
          response: {
            reviews: [],
            cursor: "cursor_page_end",
            total_matching: 3,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    // Replace global fetch during this test or use client
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    try {
      const client = new SteamReviewsClient();
      const reviews = await client.fetchAllReviews({
        appid: 3263320,
        limit: 3,
        delayMs: 0,
        filter: EUserReviewsAppReviewsFilter.Recent,
      });

      expect(reviews.length).toBe(3);
      expect(reviews[0]?.recommendationid).toBe("rev-1");
      expect(reviews[1]?.recommendationid).toBe("rev-2");
      expect(reviews[2]?.recommendationid).toBe("rev-3");
      expect(callCount).toBe(2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("stops automatically on duplicate cursor or loop", async () => {
    let callCount = 0;

    const mockFetch = async (): Promise<Response> => {
      callCount++;
      return new Response(
        JSON.stringify({
          response: {
            reviews: [
              {
                recommendationid: "loop-1",
                author: { steamid: "user-1", playtime_forever: 10, playtime_at_review: 5 },
                language: "english",
                review: "Repeated review",
                timestamp_created: 1700000001,
                timestamp_updated: 1700000001,
                voted_up: true,
                votes_up: 0,
                votes_funny: 0,
                weighted_vote_score: 0,
                comment_count: 0,
                steam_purchase: true,
                received_for_free: false,
                written_during_early_access: false,
              },
            ],
            // Cursor never advances
            cursor: "static_cursor",
            total_matching: 100,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    try {
      const client = new SteamReviewsClient();
      const reviews = await client.fetchAllReviews({
        appid: 3263320,
        limit: 50,
        initialCursor: "static_cursor",
        delayMs: 0,
      });

      // Should break after first iteration due to cursor loop protection
      expect(reviews.length).toBe(1);
      expect(callCount).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("iteratePages yields cursor metadata, handles malformed rows, and honors AbortSignal", async () => {
    let callCount = 0;

    const mockFetch = async (input: string | URL | Request): Promise<Response> => {
      callCount++;
      const urlString = input instanceof Request ? input.url : input.toString();
      const url = new URL(urlString);
      const inputJson = JSON.parse(url.searchParams.get("input_json") ?? "{}");
      const cursor = inputJson.cursor ?? "*";

      if (cursor === "*") {
        return new Response(
          JSON.stringify({
            response: {
              reviews: [
                {
                  recommendationid: "ok-1",
                  author: { steamid: "user-1", playtime_forever: 50, playtime_at_review: 50 },
                  language: "english",
                  review: "Valid review",
                  timestamp_created: 1700000010,
                  timestamp_updated: 1700000010,
                  voted_up: true,
                  extra_flag: "kept",
                },
                {
                  recommendationid: "weird-2",
                  author: null,
                  review: "Malformed author",
                },
              ],
              cursor: "cursor_2",
              total_matching: 10,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      return new Response(
        JSON.stringify({
          response: {
            reviews: [
              {
                recommendationid: "ok-3",
                author: { steamid: "user-3", playtime_forever: 10, playtime_at_review: 10 },
                language: "english",
                review: "Second page review",
                timestamp_created: 1700000001,
                timestamp_updated: 1700000001,
                voted_up: false,
              },
            ],
            cursor: "cursor_3",
            total_matching: 10,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    try {
      const client = new SteamReviewsClient();
      const controller = new AbortController();
      const pages = [];

      for await (const page of client.iteratePages({
        appid: 3263320,
        delayMs: 0,
        signal: controller.signal,
      })) {
        pages.push(page);
        controller.abort();
      }

      expect(callCount).toBe(1);
      expect(pages.length).toBe(1);
      expect(pages[0]?.nextCursor).toBe("cursor_2");
      expect(pages[0]?.reviews.length).toBe(2);
      expect(pages[0]?.reviews[0]?.raw.extra_flag).toBe("kept");
      expect(pages[0]?.reviews[1]?.recommendationid).toBe("weird-2");
      expect(pages[0]?.reviews[1]?.review).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("continues past skipped-only pages with advancing cursors and counts validated yields for iterateReviews limit", async () => {
    const requestedCursors: string[] = [];

    const mockFetch = async (input: string | URL | Request): Promise<Response> => {
      const urlString = input instanceof Request ? input.url : input.toString();
      const url = new URL(urlString);
      const inputJson = JSON.parse(url.searchParams.get("input_json") ?? "{}");
      const cursor = inputJson.cursor ?? "*";
      requestedCursors.push(cursor);

      if (cursor === "*") {
        // All items skipped (invalid/blank IDs), but cursor advances
        return new Response(
          JSON.stringify({
            response: {
              reviews: [null, { recommendationid: "  ", review: "blank id" }],
              cursor: "cursor_2",
              total_matching: 4,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (cursor === "cursor_2") {
        // 1 valid + 1 malformed (fallback) record
        return new Response(
          JSON.stringify({
            response: {
              reviews: [
                {
                  recommendationid: "valid-1",
                  author: { steamid: "u1", playtime_forever: 10, playtime_at_review: 10 },
                  language: "english",
                  review: "Good",
                  timestamp_created: 1700000002,
                  timestamp_updated: 1700000002,
                  voted_up: true,
                },
                {
                  recommendationid: "malformed-1",
                  author: null,
                  review: "Bad author",
                },
              ],
              cursor: "cursor_3",
              total_matching: 4,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      return new Response(
        JSON.stringify({
          response: {
            reviews: [
              {
                recommendationid: "valid-2",
                author: { steamid: "u2", playtime_forever: 20, playtime_at_review: 20 },
                language: "english",
                review: "Also good",
                timestamp_created: 1700000001,
                timestamp_updated: 1700000001,
                voted_up: true,
              },
            ],
            cursor: "cursor_4",
            total_matching: 4,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    try {
      const client = new SteamReviewsClient();
      const reviews = await client.fetchAllReviews({
        appid: 3263320,
        limit: 2,
        delayMs: 0,
      });

      expect(reviews.map((r) => r.recommendationid)).toEqual(["valid-1", "valid-2"]);
      expect(requestedCursors).toEqual(["*", "cursor_2", "cursor_3"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
