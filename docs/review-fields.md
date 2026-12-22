# Review data field reference

This reference describes the columns in the stored SQLite database. See the [Steamworks review API documentation](https://partner.steamgames.com/doc/webapi/IUserReviewsService) for the upstream fields and [the schema](../src/db.ts) for their storage representation.

## Reviews

Each row represents the latest stored version of a review, keyed by `(appid, recommendationid)`. The downloader updates that row when it receives an equal or newer review update timestamp. Earlier versions are overwritten. A trend grouped by creation date therefore describes the current stored versions of reviews created in each period.

| Column                                          | Meaning                                                                                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `appid`                                         | Steam App ID (integer). Scope game-specific queries by this field.                                                             |
| `recommendationid`                              | Steam review ID (text). Preserve the original string.                                                                          |
| `author_steamid`                                | Reviewer's Steam ID (text). Preserve the original string to avoid numeric precision loss.                                      |
| `language`                                      | Steam's review language label, such as `english` or `schinese`.                                                                |
| `review`                                        | Player's review text, which may be empty.                                                                                      |
| `voted_up`                                      | Steam recommendation (1 = recommended, 0 = unrecommended).                                                                     |
| `timestamp_created`, `timestamp_updated`        | Creation and last Steam update time, in Unix seconds (UTC).                                                                    |
| `ingested_at`                                   | Local Unix timestamp of the last stored upsert, including updates to metadata with the same `timestamp_updated`.               |
| `author_num_reviews`                            | Reviewer's public review count. May be NULL.                                                                                   |
| `author_playtime_at_review`                     | Playtime when the review was written, in minutes. May be NULL. Use for playtime-at-review comparisons.                         |
| `author_playtime_forever`                       | Lifetime playtime in the game reported when the record was retrieved, in minutes.                                              |
| `author_playtime_last_two_weeks`                | Playtime over the two weeks preceding the reported author snapshot, in minutes.                                                |
| `author_deck_playtime_at_review`                | Steam Deck playtime when the review was written, in minutes. May be NULL.                                                      |
| `author_last_played`                            | Steam's reported last-played time, in Unix seconds.                                                                            |
| `votes_up`, `votes_funny`                       | Counts of helpful and funny votes on the review.                                                                               |
| `weighted_vote_score`                           | Steam's calculated helpfulness score.                                                                                          |
| `comment_count`                                 | Number of comments on the review.                                                                                              |
| `steam_purchase`                                | Author bought the app through Steam (1 = yes, 0 = no).                                                                         |
| `received_for_free`                             | Author marked the app as received for free (1 = yes, 0 = no).                                                                  |
| `written_during_early_access`                   | Review was written during Early Access (1 = yes, 0 = no).                                                                      |
| `primarily_steam_deck`                          | Author played primarily on Steam Deck when writing the review (1 = yes, 0 = no).                                               |
| `refunded`                                      | Steam reports that the author refunded the app (1 = yes, 0 = no).                                                              |
| `developer_response`, `timestamp_dev_responded` | Developer response text and Unix response timestamp, when available.                                                           |
| `hardware_json`                                 | Optional hardware JSON reported with the review. RAM and VRAM are reported in MB and may be represented as numbers or strings. |
| `raw_json`                                      | Stored source review JSON, including fields beyond the extracted columns.                                                      |

Check actual NULL coverage before using optional fields for analysis. Missing playtime represents unavailable information, while zero minutes is a recorded value. Older databases may allow NULL in additional columns. Recommendation percentages should identify the denominator, especially when filtering out empty reviews or records with missing metadata.

## Collection metadata

| Table or column                             | Meaning                                                                                                                                         |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps.appid`, `apps.name`                   | Cached game name keyed by App ID. A missing name leaves the numeric ID available.                                                               |
| `scrape_state.appid`, `query_signature`     | Identifies one saved fetch query for a game.                                                                                                    |
| `filter`                                    | Steam's review ordering: `recent`, `helpful`, `updated`, or `funny`.                                                                            |
| `languages`, `review_type`, `purchase_type` | Comma-separated languages (or `all`), recommendation filter (`all`, `positive`, `negative`), and purchase filter (`all`, `steam`, `non_steam`). |
| `status`                                    | Saved historical crawl state (`in_progress` or `completed`).                                                                                    |
| `next_cursor`, `refresh_cursor`             | Resume positions for the historical crawl and incremental refresh. A non-NULL refresh cursor indicates pending refresh work.                    |
| `pages_fetched`                             | Saved historical crawl page count. Refresh pages do not increment it.                                                                           |
| `total_matching`                            | Last available Steam estimate of the number of reviews matching the fetch query. May be NULL.                                                   |
| `query_summary_json`                        | Last available Steam review summary for the fetch query. May be NULL.                                                                           |
| `started_at`, `updated_at`                  | Creation and last update timestamps of the saved query record, in Unix seconds.                                                                 |

The `reviews` table may combine reviews from multiple fetches and imports. A completed crawl describes its recorded filters at the time of collection. Compare the stored count with the last estimate, and check the update time and refresh status before drawing conclusions about coverage. Games imported from files may have no fetch record.

## Full-text index

`reviews_fts` indexes the player review and developer response. Join to `reviews` through the shared `rowid` to obtain the App ID, recommendation ID, dates, and other metadata. Use a column-specific match such as `review : crash*` for player comments.
