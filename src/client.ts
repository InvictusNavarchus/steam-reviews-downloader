import ky, { type KyInstance, SchemaValidationError } from "ky";
import { EUserReviewsAppReviewsFilter } from "./enums.ts";
import {
  type GetAppReviewsParams,
  getAppReviewsResponseSchema,
  type GetAppReviewsResponse,
  rawGetAppReviewsResponseSchema,
  type Review,
  type ReviewPage,
  type ReviewRecord,
  reviewSchema,
  type ScrapeReviewsOptions,
} from "./types.ts";

/**
 * Parses a single raw review JSON item forgivingly.
 * Preserves the untouched raw object for lossless storage and recovers
 * recommendationid even when Steam returns unexpected field types.
 */
export function parseReviewRecord(rawItem: unknown): ReviewRecord | null {
  if (typeof rawItem !== "object" || rawItem === null || Array.isArray(rawItem)) {
    return null;
  }

  const raw = rawItem as Record<string, unknown>;
  const rawId = raw.recommendationid;
  if (
    (typeof rawId !== "string" && typeof rawId !== "number") ||
    String(rawId).trim() === ""
  ) {
    return null;
  }

  const normalizedId = String(rawId);
  const parsed = reviewSchema.safeParse(raw);
  if (parsed.success) {
    return {
      recommendationid: parsed.data.recommendationid,
      review: parsed.data,
      raw,
    };
  }

  const validationWarning = parsed.error.issues
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("; ");

  return {
    recommendationid: normalizedId,
    raw,
    validationWarning,
  };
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

function buildRequestPayload(params: GetAppReviewsParams): Record<string, unknown> {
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

  return payload;
}

export const DEFAULT_DELAY_MS = 750;

export class SteamReviewsClient {
  private readonly http: KyInstance;

  constructor(apiKey?: string) {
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
    const payload = buildRequestPayload(params);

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
   * Fetches a single page with forgiving per-review parsing so one malformed
   * review never aborts a multi-page scrape.
   */
  async fetchPageRaw(
    params: GetAppReviewsParams
  ): Promise<Omit<ReviewPage, "pageNumber">> {
    const cursor = params.cursor ?? "*";
    const payload = buildRequestPayload(params);

    try {
      const parsed = await this.http
        .get("IUserReviewsService/GetAppReviews/v1/", {
          searchParams: {
            input_json: JSON.stringify(payload),
          },
        })
        .json(rawGetAppReviewsResponseSchema);

      const { reviews: rawItems, cursor: nextCursor, query_summary, total_matching } =
        parsed.response;

      const records: ReviewRecord[] = [];
      let skippedCount = 0;

      for (const item of rawItems) {
        const record = parseReviewRecord(item);
        if (!record) {
          skippedCount++;
          console.warn(
            "[SteamReviewsClient] Skipping review item missing a valid recommendationid."
          );
          continue;
        }
        if (record.validationWarning) {
          console.warn(
            `[SteamReviewsClient] Review ${record.recommendationid} failed strict validation (preserving raw JSON): ${record.validationWarning}`
          );
        }
        records.push(record);
      }

      return {
        cursor,
        nextCursor,
        reviews: records,
        fetchedCount: rawItems.length,
        skippedCount,
        querySummary: query_summary,
        totalMatching: total_matching,
      };
    } catch (error) {
      if (error instanceof SchemaValidationError) {
        console.error(
          "[SteamReviewsClient] Schema validation error on page envelope:",
          error.issues
        );
      }
      throw error;
    }
  }

  /**
   * Async generator yielding pages with cursor metadata and lossless raw records.
   * Ideal for transactional storage sinks that commit per page.
   */
  async *iteratePages(
    options: ScrapeReviewsOptions
  ): AsyncGenerator<ReviewPage, void, unknown> {
    const limit = options.limit && options.limit > 0 ? options.limit : Infinity;
    const delayMs = options.delayMs ?? DEFAULT_DELAY_MS;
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

    while (totalYielded < limit && !options.signal?.aborted) {
      pageNumber++;

      const remaining = limit - totalYielded;
      const numPerPage = Math.min(100, remaining);

      const page = await this.fetchPageRaw({
        ...options,
        filter: effectiveFilter,
        cursor,
        num_per_page: numPerPage,
      });

      if (page.fetchedCount === 0) {
        break;
      }

      const uniqueRecords: ReviewRecord[] = [];
      for (const record of page.reviews) {
        if (!seenIds.has(record.recommendationid)) {
          seenIds.add(record.recommendationid);
          uniqueRecords.push(record);
          totalYielded++;

          if (totalYielded >= limit) {
            break;
          }
        }
      }

      const yieldedPage: ReviewPage = {
        pageNumber,
        cursor,
        nextCursor: page.nextCursor,
        reviews: uniqueRecords,
        fetchedCount: page.fetchedCount,
        skippedCount: page.skippedCount,
        querySummary: page.querySummary,
        totalMatching: page.totalMatching,
      };

      yield yieldedPage;

      options.onPageFetched?.({
        pageNumber,
        fetchedCount: page.fetchedCount,
        totalCollected: totalYielded,
        cursor,
        totalMatching: page.totalMatching,
      });

      // Loop detection: stop if cursor did not advance, or if a page with valid
      // records contained only duplicates already seen in this session.
      // Continue past pages whose items were all skipped (e.g. missing IDs) when cursor advances.
      const allValidRowsWereDuplicates =
        page.reviews.length > 0 && uniqueRecords.length === 0;
      if (!page.nextCursor || page.nextCursor === cursor || allValidRowsWereDuplicates) {
        break;
      }

      cursor = page.nextCursor;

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
    options: ScrapeReviewsOptions
  ): AsyncGenerator<Review, void, unknown> {
    const targetLimit =
      options.limit && options.limit > 0 ? options.limit : Infinity;
    let validatedYielded = 0;

    for await (const page of this.iteratePages({
      ...options,
      limit: undefined,
    })) {
      for (const record of page.reviews) {
        if (record.review) {
          yield record.review;
          validatedYielded++;
          if (validatedYielded >= targetLimit) {
            return;
          }
        }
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
