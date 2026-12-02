import { z } from "zod";
import type {
  EUserReviewsAppReviewsFilter,
  EUserReviewsPurchaseType,
  EUserReviewsReviewType,
} from "./enums.ts";

/**
 * Coerce a value that could be returned as a string or number into a string.
 * Useful for 64-bit SteamIDs and recommendation IDs.
 */
const stringOrNumberToString = z
  .union([z.string(), z.number()])
  .transform((val) => String(val));

const nonBlankId = stringOrNumberToString.refine(
  (val) => val.trim().length > 0,
  "ID must not be blank"
);

const nullableNonNegativeIntWithDefault = (fallback: number) =>
  z
    .number()
    .int()
    .nonnegative()
    .nullish()
    .transform((val) => val ?? fallback);

const optionalNullableNonNegativeInt = z
  .number()
  .int()
  .nonnegative()
  .nullish()
  .transform((val) => val ?? undefined)
  .optional();

const optionalNullableInt = z
  .number()
  .int()
  .nullish()
  .transform((val) => val ?? undefined)
  .optional();

const optionalNullableString = z
  .string()
  .nullish()
  .transform((val) => val ?? undefined)
  .optional();

const nullableBoolWithDefault = (fallback: boolean) =>
  z
    .boolean()
    .nullish()
    .transform((val) => val ?? fallback);

export const authorSchema = z.looseObject({
  steamid: stringOrNumberToString,
  num_reviews: optionalNullableNonNegativeInt,
  playtime_forever: nullableNonNegativeIntWithDefault(0),
  playtime_last_two_weeks: nullableNonNegativeIntWithDefault(0),
  playtime_at_review: nullableNonNegativeIntWithDefault(0),
  deck_playtime_at_review: nullableNonNegativeIntWithDefault(0),
  last_played: nullableNonNegativeIntWithDefault(0),
});

export const hardwareSchema = z.looseObject({
  os: optionalNullableString,
  cpu_name: optionalNullableString,
  adapter_description: optionalNullableString,
  system_ram: z
    .union([z.number(), z.string()])
    .nullish()
    .transform((val) => val ?? undefined)
    .optional(),
  vram_size: z
    .union([z.number(), z.string()])
    .nullish()
    .transform((val) => val ?? undefined)
    .optional(),
});

export const reviewSchema = z.looseObject({
  recommendationid: nonBlankId,
  author: authorSchema,
  language: z
    .string()
    .nullish()
    .transform((val) => val ?? ""),
  review: z
    .string()
    .nullish()
    .transform((val) => val ?? ""),
  timestamp_created: z.number().int(),
  timestamp_updated: z.number().int(),
  voted_up: z.boolean(),
  votes_up: nullableNonNegativeIntWithDefault(0),
  votes_funny: nullableNonNegativeIntWithDefault(0),
  weighted_vote_score: z
    .union([
      z.number(),
      z.string().transform((val) => (val === "" ? 0 : Number(val))),
    ])
    .nullish()
    .transform((val) => (val !== undefined && val !== null && !Number.isNaN(val) ? val : 0)),
  comment_count: nullableNonNegativeIntWithDefault(0),
  steam_purchase: nullableBoolWithDefault(false),
  received_for_free: nullableBoolWithDefault(false),
  written_during_early_access: nullableBoolWithDefault(false),
  developer_response: optionalNullableString,
  timestamp_dev_responded: optionalNullableInt,
  primarily_steam_deck: nullableBoolWithDefault(false),
  refunded: nullableBoolWithDefault(false),
  hardware: hardwareSchema
    .nullish()
    .transform((val) => val ?? undefined)
    .optional(),
});

export const querySummarySchema = z.looseObject({
  num_reviews: nullableNonNegativeIntWithDefault(0),
  review_score: optionalNullableInt,
  review_score_desc: optionalNullableString,
  total_positive: optionalNullableNonNegativeInt,
  total_negative: optionalNullableNonNegativeInt,
  total_reviews: optionalNullableNonNegativeInt,
});

export const getAppReviewsResponseSchema = z.looseObject({
  response: z.looseObject({
    query_summary: querySummarySchema
      .nullish()
      .transform((val) => val ?? undefined)
      .optional(),
    reviews: z.array(reviewSchema).default([]),
    cursor: optionalNullableString,
    day_range_used: optionalNullableInt,
    total_matching: optionalNullableInt,
  }),
});

export const rawGetAppReviewsResponseSchema = z.looseObject({
  response: z.looseObject({
    query_summary: querySummarySchema
      .nullish()
      .transform((val) => val ?? undefined)
      .optional(),
    reviews: z.array(z.unknown()).default([]),
    cursor: optionalNullableString,
    day_range_used: optionalNullableInt,
    total_matching: optionalNullableInt,
  }),
});

export type Author = z.infer<typeof authorSchema>;
export type Hardware = z.infer<typeof hardwareSchema>;
export type Review = z.infer<typeof reviewSchema>;
export type QuerySummary = z.infer<typeof querySummarySchema>;
export type GetAppReviewsResponse = z.infer<typeof getAppReviewsResponseSchema>;

export interface ReviewRecord {
  recommendationid: string;
  review?: Review;
  raw: Record<string, unknown>;
  validationWarning?: string;
}

export interface ReviewPage {
  pageNumber: number;
  cursor: string;
  nextCursor?: string;
  reviews: ReviewRecord[];
  fetchedCount: number;
  skippedCount: number;
  querySummary?: QuerySummary;
  totalMatching?: number;
}

/**
 * Raw request parameters accepted by IUserReviewsService/GetAppReviews/v1.
 */
export interface GetAppReviewsParams {
  appid: number;
  key?: string;
  filter?: EUserReviewsAppReviewsFilter;
  languages?: string[];
  day_range?: number;
  cursor?: string;
  review_type?: EUserReviewsReviewType;
  purchase_type?: EUserReviewsPurchaseType;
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
  hardware_os?: string;
  hardware_cpu?: string;
  hardware_gpu?: string;
  hardware_device_type?: string;
}

/**
 * Options for paginated review scraping.
 */
export interface ScrapeReviewsOptions extends Omit<GetAppReviewsParams, "cursor"> {
  /**
   * Maximum number of reviews to download.
   * If omitted or set to 0, downloads all matching reviews.
   */
  limit?: number;

  /**
   * Polite delay (in ms) between consecutive requests.
   * Defaults to 750ms.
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
