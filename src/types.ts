import { z } from "zod";
import type {
  EUserReviewsAppReviewsFilter,
  EUserReviewsPurchaseType,
  EUserReviewsReviewType,
} from "./enums.ts";

const nonNegativeInt = z.number().int().nonnegative();

const nonBlankId = z
  .string()
  .refine((val) => val.trim().length > 0, "ID must not be blank");

export const authorSchema = z.looseObject({
  steamid: nonBlankId,
  num_reviews: nonNegativeInt.optional(),
  playtime_forever: nonNegativeInt,
  playtime_last_two_weeks: nonNegativeInt,
  playtime_at_review: nonNegativeInt.optional(),
  deck_playtime_at_review: nonNegativeInt.optional(),
  last_played: nonNegativeInt,
});

export const hardwareSchema = z.looseObject({
  os: z.string().optional(),
  cpu_name: z.string().optional(),
  adapter_description: z.string().optional(),
  system_ram: z.union([z.number(), z.string()]).optional(),
  vram_size: z.union([z.number(), z.string()]).optional(),
});

export const reviewSchema = z.looseObject({
  recommendationid: nonBlankId,
  author: authorSchema,
  language: z.string(),
  review: z.string(),
  timestamp_created: z.number().int(),
  timestamp_updated: z.number().int(),
  voted_up: z.boolean(),
  votes_up: nonNegativeInt,
  votes_funny: nonNegativeInt,
  weighted_vote_score: z.number().finite(),
  comment_count: nonNegativeInt,
  steam_purchase: z.boolean(),
  received_for_free: z.boolean(),
  written_during_early_access: z.boolean(),
  developer_response: z.string().optional(),
  timestamp_dev_responded: z.number().int().optional(),
  primarily_steam_deck: z.boolean(),
  refunded: z.boolean(),
  hardware: hardwareSchema.optional(),
});

export const querySummarySchema = z.looseObject({
  num_reviews: nonNegativeInt.optional(),
  review_score: z.number().int().optional(),
  review_score_desc: z.string().optional(),
  total_positive: nonNegativeInt.optional(),
  total_negative: nonNegativeInt.optional(),
  total_reviews: nonNegativeInt.optional(),
});

const responseEnvelopeBase = z.looseObject({
  query_summary: querySummarySchema.optional(),
  cursor: z.string().optional(),
  day_range_used: z.number().int().optional(),
  total_matching: z.number().int().optional(),
});

export const getAppReviewsResponseSchema = z.looseObject({
  response: responseEnvelopeBase.extend({
    reviews: z.array(reviewSchema).default([]),
  }),
});

export const rawGetAppReviewsResponseSchema = z.looseObject({
  response: responseEnvelopeBase.extend({
    reviews: z.array(z.unknown()).default([]),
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
