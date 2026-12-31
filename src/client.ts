import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import ky, { type KyInstance } from "ky";
import {
  PURCHASE_TYPE_API_VALUES,
  type PurchaseType,
  REVIEW_FILTER_API_VALUES,
  REVIEW_TYPE_API_VALUES,
  type ReviewFilter,
  type ReviewType,
} from "./filters.ts";
import {
  type GetAppReviewsResponse,
  getAppReviewsResponseSchema,
  type QuerySummary,
  type Review,
} from "./review-schema.ts";

export interface ReviewPage {
  pageNumber: number;
  cursor: string;
  nextCursor?: string;
  reviews: Review[];
  fetchedCount: number;
  querySummary?: QuerySummary;
  totalMatching?: number;
}

/**
 * Raw request parameters accepted by IUserReviewsService/GetAppReviews/v1.
 */
export interface GetAppReviewsParams {
  appid: number;
  key?: string;
  filter?: ReviewFilter;
  languages?: string[];
  day_range?: number;
  cursor?: string;
  review_type?: ReviewType;
  purchase_type?: PurchaseType;
  num_per_page?: number;
  filter_offtopic_activity?: boolean;
  display_language?: string;
  use_review_quality?: boolean;
  date_range_start?: number;
  date_range_end?: number;
  date_range_exclude?: boolean;
  playtime_min_hours?: number;
  playtime_max_hours?: number;
  primarily_steam_deck?: boolean;
}

/**
 * Options for paginated review scraping.
 */
export interface ScrapeReviewsOptions
  extends Omit<GetAppReviewsParams, "cursor"> {
  /**
   * Maximum number of reviews to download.
   * If omitted or set to 0, downloads all matching reviews.
   */
  limit?: number;

  /**
   * Polite delay (in ms) between consecutive requests.
   * Defaults to DEFAULT_DELAY_MS.
   */
  delayMs?: number;

  /**
   * Initial cursor to resume pagination from (defaults to "*").
   */
  initialCursor?: string;

  /**
   * Optional AbortSignal to stop pagination cleanly between pages or during delays.
   */
  signal?: AbortSignal;

  /**
   * Optional callback triggered on each fetched page.
   */
  onPageFetched?: (info: {
    pageNumber: number;
    fetchedCount: number;
    totalCollected: number;
    cursor: string;
    totalMatching?: number;
  }) => void;
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function buildRequestPayload(
  params: GetAppReviewsParams,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    appid: params.appid,
    cursor: params.cursor ?? "*",
    num_per_page: Math.min(params.num_per_page ?? 100, 100),
  };

  if (params.filter !== undefined)
    payload.filter = REVIEW_FILTER_API_VALUES[params.filter];
  if (params.languages && params.languages.length > 0)
    payload.languages = params.languages;
  if (params.day_range !== undefined) payload.day_range = params.day_range;
  if (params.review_type !== undefined) {
    payload.review_type = REVIEW_TYPE_API_VALUES[params.review_type];
  }
  if (params.purchase_type !== undefined) {
    payload.purchase_type = PURCHASE_TYPE_API_VALUES[params.purchase_type];
  }
  if (params.filter_offtopic_activity !== undefined) {
    payload.filter_offtopic_activity = params.filter_offtopic_activity;
  }
  if (params.display_language)
    payload.display_language = params.display_language;
  if (params.use_review_quality !== undefined) {
    payload.use_review_quality = params.use_review_quality;
  }
  if (params.date_range_start !== undefined)
    payload.date_range_start = params.date_range_start;
  if (params.date_range_end !== undefined)
    payload.date_range_end = params.date_range_end;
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

  return payload;
}

export const DEFAULT_DELAY_MS = 300;

export class SteamReviewsClient {
  private readonly http: KyInstance;

  constructor(
    apiKey?: string,
    private readonly failureDir = process.cwd(),
  ) {
    this.http = ky.create({
      baseUrl: "https://api.steampowered.com/",
      timeout: 15_000,
      retry: {
        limit: 5,
        statusCodes: [408, 413, 429, 500, 502, 503, 504],
        delay: (attemptCount) => 2_000 * 2 ** (attemptCount - 1),
        backoffLimit: 30_000,
        jitter: true,
        retryOnTimeout: true,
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
              `[SteamReviewsClient] Retrying request (attempt ${retryCount}) due to: ${error.message}`,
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
    const payload = buildRequestPayload(params);

    const text = await this.http
      .get("IUserReviewsService/GetAppReviews/v1/", {
        searchParams: { input_json: JSON.stringify(payload) },
      })
      .text();

    try {
      const data: unknown = JSON.parse(text);
      return getAppReviewsResponseSchema.parse(data);
    } catch (error) {
      const file = resolve(
        this.failureDir,
        `steam-rejected-${params.appid}-${crypto.randomUUID()}.json`,
      );
      let diagnostic: string;
      try {
        await writeFile(file, text, { flag: "wx", mode: 0o600 });
        diagnostic = `Response saved to ${file}`;
      } catch (saveError) {
        diagnostic = `Could not save response to ${file}: ${String(saveError)}`;
      }
      throw new Error(
        `Invalid Steam response for App ID ${params.appid}. ${diagnostic}\n${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }

  /**
   * Async generator yielding validated pages with cursor metadata.
   * Ideal for transactional storage sinks that commit per page.
   */
  async *iteratePages(
    options: ScrapeReviewsOptions,
  ): AsyncGenerator<ReviewPage, void, unknown> {
    const limit = options.limit && options.limit > 0 ? options.limit : Infinity;
    const delayMs = options.delayMs ?? DEFAULT_DELAY_MS;
    let cursor = options.initialCursor ?? "*";
    let pageNumber = 0;
    let totalYielded = 0;

    // Default to recent filter when scraping to ensure we eventually get an empty page
    // (helpful filter widens date range indefinitely according to Valve docs)
    const effectiveFilter = options.filter ?? "recent";

    const seenIds = new Set<string>();

    while (totalYielded < limit && !options.signal?.aborted) {
      pageNumber++;

      const remaining = limit - totalYielded;
      const numPerPage = Math.min(100, remaining);

      const { response } = await this.fetchPage({
        ...options,
        filter: effectiveFilter,
        cursor,
        num_per_page: numPerPage,
      });

      const fetchedReviews = response.reviews;
      if (fetchedReviews.length === 0) {
        break;
      }

      const uniqueReviews: Review[] = [];
      for (const review of fetchedReviews) {
        if (!seenIds.has(review.recommendationid)) {
          seenIds.add(review.recommendationid);
          uniqueReviews.push(review);
          totalYielded++;

          if (totalYielded >= limit) {
            break;
          }
        }
      }

      const nextCursor = response.cursor;
      const yieldedPage: ReviewPage = {
        pageNumber,
        cursor,
        nextCursor,
        reviews: uniqueReviews,
        fetchedCount: fetchedReviews.length,
        querySummary: response.query_summary,
        totalMatching: response.total_matching,
      };

      yield yieldedPage;

      options.onPageFetched?.({
        pageNumber,
        fetchedCount: fetchedReviews.length,
        totalCollected: totalYielded,
        cursor,
        totalMatching: response.total_matching,
      });

      // Loop detection: stop if cursor did not advance, or if the entire page
      // contained only duplicates already seen in this session.
      if (!nextCursor || nextCursor === cursor || uniqueReviews.length === 0) {
        break;
      }

      cursor = nextCursor;

      // Polite delay between consecutive pages
      if (delayMs > 0 && totalYielded < limit && !options.signal?.aborted) {
        await abortableDelay(delayMs, options.signal);
      }
    }
  }

  /**
   * Async generator yielding validated reviews one by one.
   * Handles cursor pagination, rate limits, and duplicate loop protection.
   */
  async *iterateReviews(
    options: ScrapeReviewsOptions,
  ): AsyncGenerator<Review, void, unknown> {
    for await (const page of this.iteratePages(options)) {
      for (const review of page.reviews) {
        yield review;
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
