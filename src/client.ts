import ky, { type KyInstance, SchemaValidationError } from "ky";
import { EUserReviewsAppReviewsFilter } from "./enums.ts";
import {
  type GetAppReviewsParams,
  getAppReviewsResponseSchema,
  type GetAppReviewsResponse,
  type Review,
  type ScrapeReviewsOptions,
} from "./types.ts";

export class SteamReviewsClient {
  private readonly http: KyInstance;

  constructor(apiKey?: string) {
    this.http = ky.create({
      baseUrl: "https://api.steampowered.com/",
      timeout: 15_000,
      retry: {
        limit: 4,
        statusCodes: [408, 413, 429, 500, 502, 503, 504],
        backoffLimit: 8_000,
      },
      hooks: {
        beforeRequest: [
          ({ request }) => {
            if (apiKey) {
              const url = new URL(request.url);
              if (!url.searchParams.has("key")) {
                url.searchParams.set("key", apiKey);
                return new Request(url.toString(), request);
              }
            }
          },
        ],
        beforeRetry: [
          ({ error, retryCount }) => {
            console.warn(
              `[SteamReviewsClient] Retrying request (attempt ${retryCount}) due to: ${error.message}`
            );
          },
        ],
      },
    });
  }

  /**
   * Fetches a single page of user reviews from IUserReviewsService/GetAppReviews/v1.
   */
  async fetchPage(params: GetAppReviewsParams): Promise<GetAppReviewsResponse> {
    const payload: Record<string, unknown> = {
      appid: params.appid,
      cursor: params.cursor ?? "*",
      num_per_page: Math.min(params.num_per_page ?? 100, 100),
    };

    if (params.filter !== undefined) payload.filter = params.filter;
    if (params.languages && params.languages.length > 0) payload.languages = params.languages;
    if (params.day_range !== undefined) payload.day_range = params.day_range;
    if (params.review_type !== undefined) payload.review_type = params.review_type;
    if (params.purchase_type !== undefined) payload.purchase_type = params.purchase_type;
    if (params.filter_offtopic_activity !== undefined) {
      payload.filter_offtopic_activity = params.filter_offtopic_activity;
    }
    if (params.display_language) payload.display_language = params.display_language;
    if (params.use_review_quality !== undefined) {
      payload.use_review_quality = params.use_review_quality;
    }
    if (params.date_range_start !== undefined) payload.date_range_start = params.date_range_start;
    if (params.date_range_end !== undefined) payload.date_range_end = params.date_range_end;
    if (params.date_range_exclude !== undefined) {
      payload.date_range_exclude = params.date_range_exclude;
    }
    if (params.playtime_min_hours !== undefined) {
      payload.playtime_min_hours = params.playtime_min_hours;
    }
    if (params.playtime_max_hours !== undefined) {
      payload.playtime_max_hours = params.playtime_max_hours;
    }
    if (params.primarily_steam_deck !== undefined) {
      payload.primarily_steam_deck = params.primarily_steam_deck;
    }
    if (params.key) payload.key = params.key;

    try {
      return await this.http
        .get("IUserReviewsService/GetAppReviews/v1/", {
          searchParams: {
            input_json: JSON.stringify(payload),
          },
        })
        .json(getAppReviewsResponseSchema);
    } catch (error) {
      if (error instanceof SchemaValidationError) {
        console.error(
          "[SteamReviewsClient] Schema validation error on response:",
          error.issues
        );
      }
      throw error;
    }
  }

  /**
   * Async generator yielding reviews page by page.
   * Handles cursor pagination, rate limits, and duplicate loop protection.
   */
  async *iterateReviews(
    options: ScrapeReviewsOptions
  ): AsyncGenerator<Review, void, unknown> {
    const limit = options.limit && options.limit > 0 ? options.limit : Infinity;
    const delayMs = options.delayMs ?? 300;
    let cursor = options.initialCursor ?? "*";
    let pageNumber = 0;
    let totalYielded = 0;

    // Default to Recent filter when scraping to ensure we eventually get an empty page
    // (Helpful filter widens date range indefinitely according to Valve docs)
    const effectiveFilter =
      options.filter !== undefined
        ? options.filter
        : EUserReviewsAppReviewsFilter.Recent;

    const seenIds = new Set<string>();

    while (totalYielded < limit) {
      pageNumber++;

      const remaining = limit - totalYielded;
      const numPerPage = Math.min(100, remaining);

      const response = await this.fetchPage({
        ...options,
        filter: effectiveFilter,
        cursor,
        num_per_page: numPerPage,
      });

      const { reviews, cursor: nextCursor, total_matching } = response.response;

      if (!reviews || reviews.length === 0) {
        break;
      }

      let newReviewsOnThisPage = 0;

      for (const review of reviews) {
        if (!seenIds.has(review.recommendationid)) {
          seenIds.add(review.recommendationid);
          yield review;
          totalYielded++;
          newReviewsOnThisPage++;

          if (totalYielded >= limit) {
            break;
          }
        }
      }

      options.onPageFetched?.({
        pageNumber,
        fetchedCount: reviews.length,
        totalCollected: totalYielded,
        cursor,
        totalMatching: total_matching,
      });

      // Loop detection: if no new reviews were found or cursor did not advance
      if (!nextCursor || nextCursor === cursor || newReviewsOnThisPage === 0) {
        break;
      }

      cursor = nextCursor;

      // Polite delay between consecutive pages
      if (delayMs > 0 && totalYielded < limit) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  /**
   * Collects reviews into an in-memory array.
   */
  async fetchAllReviews(options: ScrapeReviewsOptions): Promise<Review[]> {
    const results: Review[] = [];
    for await (const review of this.iterateReviews(options)) {
      results.push(review);
    }
    return results;
  }
}
