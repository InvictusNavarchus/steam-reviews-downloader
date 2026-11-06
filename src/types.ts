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

export const authorSchema = z.object({
  steamid: stringOrNumberToString,
  num_reviews: z.number().int().nonnegative().optional(),
  playtime_forever: z.number().int().nonnegative().default(0),
  playtime_last_two_weeks: z.number().int().nonnegative().optional().default(0),
  playtime_at_review: z.number().int().nonnegative().default(0),
  deck_playtime_at_review: z.number().int().nonnegative().optional().default(0),
  last_played: z.number().int().nonnegative().optional().default(0),
});

export const hardwareSchema = z.object({
  os: z.string().optional(),
  cpu_name: z.string().optional(),
  adapter_description: z.string().optional(),
  system_ram: z.union([z.number(), z.string()]).optional(),
  vram_size: z.union([z.number(), z.string()]).optional(),
});

export const reviewSchema = z.object({
  recommendationid: stringOrNumberToString,
  author: authorSchema,
  language: z.string().default(""),
  review: z.string().default(""),
  timestamp_created: z.number().int(),
  timestamp_updated: z.number().int(),
  voted_up: z.boolean(),
  votes_up: z.number().int().nonnegative().default(0),
  votes_funny: z.number().int().nonnegative().default(0),
  weighted_vote_score: z
    .union([z.number(), z.string().transform(Number)])
    .default(0),
  comment_count: z.number().int().nonnegative().default(0),
  steam_purchase: z.boolean().default(false),
  received_for_free: z.boolean().default(false),
  written_during_early_access: z.boolean().default(false),
  developer_response: z.string().optional(),
  timestamp_dev_responded: z.number().int().optional(),
  primarily_steam_deck: z.boolean().optional().default(false),
  refunded: z.boolean().optional().default(false),
  hardware: hardwareSchema.optional(),
});

export const querySummarySchema = z.object({
  num_reviews: z.number().int().nonnegative().default(0),
  review_score: z.number().int().optional(),
  review_score_desc: z.string().optional(),
  total_positive: z.number().int().nonnegative().optional(),
  total_negative: z.number().int().nonnegative().optional(),
  total_reviews: z.number().int().nonnegative().optional(),
});

export const getAppReviewsResponseSchema = z.object({
  response: z.object({
    query_summary: querySummarySchema.optional(),
    reviews: z.array(reviewSchema).default([]),
    cursor: z.string().optional(),
    day_range_used: z.number().int().optional(),
    total_matching: z.number().int().optional(),
  }),
});

export type Author = z.infer<typeof authorSchema>;
export type Hardware = z.infer<typeof hardwareSchema>;
export type Review = z.infer<typeof reviewSchema>;
export type QuerySummary = z.infer<typeof querySummarySchema>;
export type GetAppReviewsResponse = z.infer<typeof getAppReviewsResponseSchema>;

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
   * Defaults to 300ms.
   */
  delayMs?: number;

  /**
   * Initial cursor to resume pagination from (defaults to "*").
   */
  initialCursor?: string;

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
