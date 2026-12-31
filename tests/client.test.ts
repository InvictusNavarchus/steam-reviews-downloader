import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SteamReviewsClient } from "../src/client.ts";
import {
  getAppReviewsResponseSchema,
  reviewSchema,
} from "../src/review-schema.ts";

function makeReview(overrides: Record<string, unknown> = {}) {
  return {
    recommendationid: "198648977",
    author: {
      steamid: "76561198360974676",
      num_reviews: 12,
      playtime_forever: 348,
      playtime_last_two_weeks: 45,
      playtime_at_review: 180,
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
    ...overrides,
  };
}

describe("Steam Reviews Schema Validation", () => {
  test("successfully validates a full review object", () => {
    const rawReview = makeReview({
      author: {
        steamid: "76561198360974676",
        num_reviews: 12,
        playtime_forever: 348,
        playtime_last_two_weeks: 45,
        playtime_at_review: 180,
        deck_playtime_at_review: 0,
        last_played: 1720000000,
      },
      hardware: {
        os: "Windows 11",
        cpu_name: "AMD Ryzen 7 7800X3D",
        adapter_description: "NVIDIA GeForce RTX 4080",
        system_ram: 32768,
        vram_size: 16384,
      },
    });

    const parsed = reviewSchema.parse(rawReview);
    expect(parsed.recommendationid).toBe("198648977");
    expect(parsed.author.steamid).toBe("76561198360974676");
    expect(parsed.voted_up).toBe(true);
    expect(parsed.votes_up).toBe(14);
    expect(parsed.hardware?.cpu_name).toBe("AMD Ryzen 7 7800X3D");
  });

  test("allows optional protobuf fields to be omitted and rejects non-official field types", () => {
    const minimalReview = makeReview({
      author: {
        steamid: "987654321",
        playtime_forever: 100,
        playtime_last_two_weeks: 0,
        last_played: 1700000000,
      },
    });

    const parsed = reviewSchema.parse(minimalReview);
    expect(parsed.author.playtime_at_review).toBeUndefined();
    expect(parsed.author.deck_playtime_at_review).toBeUndefined();
    expect(parsed.developer_response).toBeUndefined();
    expect(parsed.hardware).toBeUndefined();

    expect(
      reviewSchema.safeParse(makeReview({ recommendationid: 123456789 }))
        .success,
    ).toBe(false);
    expect(
      reviewSchema.safeParse(makeReview({ weighted_vote_score: "0.5" }))
        .success,
    ).toBe(false);
    expect(
      reviewSchema.safeParse(
        makeReview({ weighted_vote_score: Number.POSITIVE_INFINITY }),
      ).success,
    ).toBe(false);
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
        reviews: [makeReview({ recommendationid: "1" })],
        cursor: "cursor_page_2",
        total_matching: 160,
      },
    };

    const parsed = getAppReviewsResponseSchema.parse(rawResponse);
    expect(parsed.response.reviews.length).toBe(1);
    expect(parsed.response.cursor).toBe("cursor_page_2");
    expect(parsed.response.query_summary?.review_score_desc).toBe(
      "Very Positive",
    );
  });

  test("rejects unknown fields throughout Steam responses", () => {
    const rawReview = makeReview({
      recommendationid: "555",
      author: {
        steamid: "777",
        playtime_forever: 60,
        playtime_last_two_weeks: 0,
        playtime_at_review: 30,
        last_played: 1700000000,
        new_author_badge: "veteran",
      },
      future_valve_field: { tier: "gold" },
    });

    expect(() => reviewSchema.parse(rawReview)).toThrow("new_author_badge");
    expect(() => reviewSchema.parse(rawReview)).toThrow("future_valve_field");
    expect(() =>
      reviewSchema.parse(makeReview({ hardware: { future_gpu: true } })),
    ).toThrow("future_gpu");
    for (const response of [
      { future_count: 1 },
      { query_summary: { future_count: 1 } },
    ]) {
      expect(() => getAppReviewsResponseSchema.parse({ response })).toThrow(
        "future_count",
      );
    }
  });

  test("rejects unpaired surrogates in scalar text before page persistence", () => {
    const bad = "\udc00";
    for (const fields of [
      { recommendationid: bad },
      { author: { ...makeReview().author, steamid: bad } },
      { language: bad },
      { review: bad },
      { developer_response: bad },
    ]) {
      expect(() => reviewSchema.parse(makeReview(fields))).toThrow(
        "unpaired Unicode surrogate",
      );
    }
    expect(() =>
      getAppReviewsResponseSchema.parse({ response: { cursor: bad } }),
    ).toThrow("unpaired Unicode surrogate");
  });

  test("rejects malformed review items strictly", () => {
    expect(reviewSchema.safeParse({ review: "no id" }).success).toBe(false);
    expect(
      reviewSchema.safeParse(makeReview({ recommendationid: "" })).success,
    ).toBe(false);
    expect(
      reviewSchema.safeParse(makeReview({ recommendationid: "   " })).success,
    ).toBe(false);
    expect(reviewSchema.safeParse("not-an-object").success).toBe(false);
    expect(
      reviewSchema.safeParse(
        makeReview({
          author: {
            steamid: "1",
            playtime_forever: -1,
            playtime_last_two_weeks: 0,
            last_played: 1700000000,
          },
        }),
      ).success,
    ).toBe(false);
  });
});

describe("SteamReviewsClient Pagination Logic", () => {
  test("paginates through multiple pages until target limit is reached", async () => {
    let callCount = 0;

    // Custom mock fetch to simulate Steam API responses with pagination
    const mockFetch = async (
      input: string | URL | Request,
    ): Promise<Response> => {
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
                makeReview({
                  recommendationid: "rev-1",
                  timestamp_created: 1700000001,
                  timestamp_updated: 1700000001,
                }),
                makeReview({
                  recommendationid: "rev-2",
                  voted_up: false,
                  timestamp_created: 1700000002,
                  timestamp_updated: 1700000002,
                }),
              ],
              cursor: "cursor_page_2",
              total_matching: 3,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (cursor === "cursor_page_2") {
        return new Response(
          JSON.stringify({
            response: {
              reviews: [
                makeReview({
                  recommendationid: "rev-3",
                  timestamp_created: 1700000003,
                  timestamp_updated: 1700000003,
                }),
              ],
              cursor: "cursor_page_3",
              total_matching: 3,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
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
        { status: 200, headers: { "Content-Type": "application/json" } },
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
        filter: "recent",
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
              makeReview({
                recommendationid: "loop-1",
                review: "Repeated review",
              }),
            ],
            // Cursor never advances
            cursor: "static_cursor",
            total_matching: 100,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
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

  test("iteratePages yields cursor metadata and honors AbortSignal", async () => {
    let callCount = 0;

    const mockFetch = async (
      input: string | URL | Request,
    ): Promise<Response> => {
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
                makeReview({ recommendationid: "ok-1" }),
                makeReview({ recommendationid: "ok-2" }),
              ],
              cursor: "cursor_2",
              total_matching: 10,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          response: {
            reviews: [
              makeReview({ recommendationid: "ok-3", voted_up: false }),
            ],
            cursor: "cursor_3",
            total_matching: 10,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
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

      expect(pages[0]?.reviews[1]?.recommendationid).toBe("ok-2");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("saves the rejected response and fails fast when Steam returns a malformed review", async () => {
    const mockFetch = async (): Promise<Response> =>
      new Response(
        JSON.stringify({
          response: {
            reviews: [
              makeReview({ recommendationid: "valid-1" }),
              {
                recommendationid: "malformed-1",
                author: null,
                review: "Bad author",
              },
            ],
            cursor: "cursor_2",
            total_matching: 2,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    const dir = mkdtempSync(join(tmpdir(), "steam-rejected-"));
    try {
      const client = new SteamReviewsClient("private-key", dir);
      await expect(
        client.fetchAllReviews({
          appid: 3263320,
          limit: 2,
          delayMs: 0,
        }),
      ).rejects.toThrow(/App ID 3263320[\s\S]*author/);
      const [name] = readdirSync(dir);
      if (!name) throw new Error("Missing rejected response file");
      const path = join(dir, name);
      if (process.platform !== "win32") {
        expect(statSync(path).mode & 0o777).toBe(0o600);
      }
      expect(await Bun.file(path).text()).toEqual(
        await (await mockFetch()).text(),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
      globalThis.fetch = originalFetch;
    }
  });
});
