import { z } from "zod";

const nonNegativeInt = z.number().int().nonnegative();

// SQLite replaces unpaired surrogates in directly bound text with U+FFFD.
const sqliteText = z
  .string()
  .refine(
    (value) => value.isWellFormed(),
    "Text contains an unpaired Unicode surrogate",
  );

const nonBlankId = sqliteText.refine(
  (val) => val.trim().length > 0,
  "ID must not be blank",
);

export const authorSchema = z.strictObject({
  steamid: nonBlankId,
  num_reviews: nonNegativeInt.optional(),
  playtime_forever: nonNegativeInt,
  playtime_last_two_weeks: nonNegativeInt,
  playtime_at_review: nonNegativeInt.optional(),
  deck_playtime_at_review: nonNegativeInt.optional(),
  last_played: nonNegativeInt,
});

export const hardwareSchema = z.strictObject({
  os: z.string().optional(),
  cpu_name: z.string().optional(),
  adapter_description: z.string().optional(),
  system_ram: z.union([z.number(), z.string()]).optional(),
  vram_size: z.union([z.number(), z.string()]).optional(),
});

export const reviewSchema = z.strictObject({
  recommendationid: nonBlankId,
  author: authorSchema,
  language: sqliteText,
  review: sqliteText,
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
  developer_response: sqliteText.optional(),
  timestamp_dev_responded: z.number().int().optional(),
  primarily_steam_deck: z.boolean(),
  refunded: z.boolean(),
  hardware: hardwareSchema.optional(),
});

// App IDs belong to exported files, never to the Steam review itself.
export const importedReviewSchema = reviewSchema.extend({
  appid: z.unknown().optional(),
});

export const querySummarySchema = z.strictObject({
  num_reviews: nonNegativeInt.optional(),
  review_score: z.number().int().optional(),
  review_score_desc: z.string().optional(),
  total_positive: nonNegativeInt.optional(),
  total_negative: nonNegativeInt.optional(),
  total_reviews: nonNegativeInt.optional(),
});

export const getAppReviewsResponseSchema = z.strictObject({
  response: z.strictObject({
    query_summary: querySummarySchema.optional(),
    reviews: z.array(reviewSchema).default([]),
    cursor: sqliteText.optional(),
    day_range_used: z.number().int().optional(),
    total_matching: z.number().int().optional(),
  }),
});

export type Author = z.infer<typeof authorSchema>;
export type Hardware = z.infer<typeof hardwareSchema>;
export type Review = z.infer<typeof reviewSchema>;
export type QuerySummary = z.infer<typeof querySummarySchema>;
export type GetAppReviewsResponse = z.infer<typeof getAppReviewsResponseSchema>;
