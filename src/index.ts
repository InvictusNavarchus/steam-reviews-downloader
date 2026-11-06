import { parseArgs } from "util";
import { resolve } from "path";
import type { FileSink } from "bun";
import { SteamReviewsClient } from "./client.ts";
import {
  EUserReviewsAppReviewsFilter,
  EUserReviewsPurchaseType,
  EUserReviewsReviewType,
} from "./enums.ts";
import type { Review } from "./types.ts";

function printUsage(): void {
  console.log(`
Steam Reviews Downloader (Modern Bun + TypeScript + Ky + Zod)

Usage:
  bun run src/index.ts <appid> [options]
  bun run src/index.ts --appid=<appid> [options]

Options:
  -a, --appid <number>          Steam App ID (e.g. 3263320)
  -l, --limit <number>          Max reviews to fetch (default: 100, use 0 for all)
  -f, --filter <type>           Sort filter: recent, helpful, updated, funny (default: recent)
      --language <lang>         Language code (e.g. english, schinese) or 'all' (default: all)
      --review-type <type>      Review type: all, positive, negative (default: all)
      --purchase-type <type>    Purchase type: all, steam, non_steam (default: all)
  -o, --output <file>           Output file path (default: ./reviews-<appid>.<format>)
      --format <format>         Output format: json, ndjson (default: json)
  -d, --delay <ms>              Delay between batch requests in ms (default: 300)
  -k, --api-key <key>           Optional Steam API key (defaults to STEAM_API_KEY env)
  -h, --help                    Show this help message

Examples:
  bun run src/index.ts 3263320 --limit 200
  bun run src/index.ts 3263320 --limit 0 --format ndjson --output carry_the_glass.ndjson
  bun run src/index.ts 1086940 --filter helpful --language english
`);
}

function parseFilter(filterStr?: string): EUserReviewsAppReviewsFilter {
  switch (filterStr?.toLowerCase()) {
    case "helpful":
      return EUserReviewsAppReviewsFilter.Helpful;
    case "updated":
      return EUserReviewsAppReviewsFilter.Updated;
    case "funny":
      return EUserReviewsAppReviewsFilter.Funny;
    case "recent":
    default:
      return EUserReviewsAppReviewsFilter.Recent;
  }
}

function parseReviewType(typeStr?: string): EUserReviewsReviewType {
  switch (typeStr?.toLowerCase()) {
    case "positive":
      return EUserReviewsReviewType.Positive;
    case "negative":
      return EUserReviewsReviewType.Negative;
    case "all":
    default:
      return EUserReviewsReviewType.All;
  }
}

function parsePurchaseType(typeStr?: string): EUserReviewsPurchaseType {
  switch (typeStr?.toLowerCase()) {
    case "steam":
      return EUserReviewsPurchaseType.Steam;
    case "non_steam":
      return EUserReviewsPurchaseType.NonSteamPurchase;
    case "all":
    default:
      return EUserReviewsPurchaseType.All;
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      appid: { type: "string", short: "a" },
      limit: { type: "string", short: "l", default: "100" },
      filter: { type: "string", short: "f", default: "recent" },
      language: { type: "string", default: "all" },
      "review-type": { type: "string", default: "all" },
      "purchase-type": { type: "string", default: "all" },
      output: { type: "string", short: "o" },
      format: { type: "string", default: "json" },
      delay: { type: "string", short: "d", default: "300" },
      "api-key": { type: "string", short: "k" },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: true,
  });

  if (values.help) {
    printUsage();
    process.exit(0);
  }

  const rawAppId = values.appid ?? positionals[0];
  if (!rawAppId || isNaN(Number(rawAppId))) {
    console.error("Error: A valid numeric Steam App ID is required.");
    printUsage();
    process.exit(1);
  }

  const appid = Number(rawAppId);
  const limit = Number(values.limit);
  const delayMs = Math.max(0, Number(values.delay));
  const format = values.format === "ndjson" ? "ndjson" : "json";
  const apiKey = values["api-key"] ?? process.env.STEAM_API_KEY;

  const defaultFileName = `reviews-${appid}.${format}`;
  const outputPath = resolve(process.cwd(), values.output ?? defaultFileName);

  const filter = parseFilter(values.filter);
  const reviewType = parseReviewType(values["review-type"]);
  const purchaseType = parsePurchaseType(values["purchase-type"]);
  const languages = values.language ? [values.language] : ["all"];

  console.log(`Starting Steam reviews downloader:`);
  console.log(`  App ID:        ${appid}`);
  console.log(`  Target limit:  ${limit === 0 ? "Unlimited (all reviews)" : limit}`);
  console.log(`  Filter:        ${values.filter}`);
  console.log(`  Language:      ${languages.join(", ")}`);
  console.log(`  Format:        ${format}`);
  console.log(`  Output file:   ${outputPath}`);
  console.log(`  Request delay: ${delayMs}ms`);
  console.log("--------------------------------------------------");

  const client = new SteamReviewsClient(apiKey);
  const collectedReviews: Review[] = [];
  const startTime = performance.now();

  let ndjsonWriter: FileSink | undefined;
  if (format === "ndjson") {
    const file = Bun.file(outputPath);
    ndjsonWriter = file.writer();
  }

  try {
    for await (const review of client.iterateReviews({
      appid,
      limit,
      delayMs,
      filter,
      languages,
      review_type: reviewType,
      purchase_type: purchaseType,
      onPageFetched: ({ pageNumber, fetchedCount, totalCollected, totalMatching }) => {
        const totalInfo = totalMatching !== undefined ? ` / ~${totalMatching}` : "";
        console.log(
          `[Page ${pageNumber}] Fetched ${fetchedCount} reviews (Total so far: ${totalCollected}${totalInfo})`
        );
      },
    })) {
      if (format === "ndjson" && ndjsonWriter) {
        ndjsonWriter.write(`${JSON.stringify(review)}\n`);
      } else {
        collectedReviews.push(review);
      }
    }

    if (format === "ndjson" && ndjsonWriter) {
      await ndjsonWriter.end();
    } else {
      await Bun.write(outputPath, JSON.stringify(collectedReviews, null, 2));
    }

    const elapsedSeconds = ((performance.now() - startTime) / 1000).toFixed(2);
    const finalCount = format === "ndjson" ? "All stream-written" : collectedReviews.length;

    console.log("--------------------------------------------------");
    console.log(`Successfully completed in ${elapsedSeconds}s!`);
    console.log(`Total reviews saved: ${finalCount}`);
    console.log(`Output written to:   ${outputPath}`);
  } catch (error) {
    if (ndjsonWriter) {
      try {
        await ndjsonWriter.end();
      } catch {
        // ignore write stream close error on exit
      }
    }
    console.error("\nDownload encountered an error:", error);
    process.exit(1);
  }
}

if (import.meta.main) {
  main();
}
