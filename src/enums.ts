/**
 * Sort order for IUserReviewsService/GetAppReviews.
 */
export enum EUserReviewsAppReviewsFilter {
  Helpful = 0,
  Recent = 1,
  Updated = 2,
  Funny = 3,
}

/**
 * Filter by review sentiment.
 */
export enum EUserReviewsReviewType {
  All = 0,
  Positive = 1,
  Negative = 2,
}

/**
 * Filter by purchase source.
 */
export enum EUserReviewsPurchaseType {
  Steam = 0,
  All = 1,
  NonSteamPurchase = 2,
}
