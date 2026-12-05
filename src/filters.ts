/**
 * Sort order for IUserReviewsService/GetAppReviews.
 */
export const REVIEW_FILTER_API_VALUES = {
  recent: 1,
  helpful: 0,
  updated: 2,
  funny: 3,
} as const;
export type ReviewFilter = keyof typeof REVIEW_FILTER_API_VALUES;

/**
 * Filter by review sentiment.
 */
export const REVIEW_TYPE_API_VALUES = {
  all: 0,
  positive: 1,
  negative: 2,
} as const;
export type ReviewType = keyof typeof REVIEW_TYPE_API_VALUES;

/**
 * Filter by purchase source.
 */
export const PURCHASE_TYPE_API_VALUES = {
  all: 1,
  steam: 0,
  non_steam: 2,
} as const;
export type PurchaseType = keyof typeof PURCHASE_TYPE_API_VALUES;
