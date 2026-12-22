import { formatAppName } from "../app-metadata.ts";
import type { ReviewPage } from "../client.ts";
import type { UpsertBatchResult } from "../db.ts";
import type {
  FetchCommandOptions,
  FetchCommandSummary,
  FetchMode,
  FetchPlan,
  FetchRun,
} from "./fetch-state.ts";

const formatCount = new Intl.NumberFormat("en-US").format;
const ETA_WINDOW_PAGES = 5;

interface ProgressSample {
  readonly time: number;
  readonly completed: number;
  readonly fetched: number;
}

interface ProgressState {
  readonly startTime: number;
  readonly samples: readonly ProgressSample[];
  readonly sawLiveEstimate: boolean;
}

interface PageProgressInput {
  options: Pick<FetchCommandOptions, "refresh" | "limit">;
  plan: Pick<FetchPlan, "trackStored" | "savedEstimate">;
  page: ReviewPage;
  batch: UpsertBatchResult;
  run: FetchRun;
  completed: number;
  now: number;
  isLastPageFromApi: boolean;
  interrupted: boolean;
}

function formatEta(seconds: number): string {
  const totalSeconds = Math.ceil(seconds);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const remainder = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${remainder}s`;
  return `${remainder}s`;
}

function formatMode(mode: FetchMode): string {
  switch (mode.kind) {
    case "full":
      return "Full ingest";
    case "fresh":
      return "Fresh restart";
    case "refresh":
      return "Refresh (newest first)";
    case "resume-refresh":
      return "Refresh (resuming interrupted refresh)";
    case "completed":
      return "Already complete";
    case "resume":
      return `Resume (after ${formatCount(mode.savedPages)} saved ${mode.savedPages === 1 ? "page" : "pages"})`;
  }
}

export function formatFetchHeader(
  options: FetchCommandOptions,
  plan: FetchPlan,
  cachedName: string | null,
  storedAtStart: number,
): string[] {
  const appName = formatAppName(cachedName);
  const appLabel =
    appName === null
      ? `App ID ${options.appid}`
      : `${appName} (App ID ${options.appid})`;
  const lines = [
    `Steam reviews for ${appLabel}`,
    `  Mode:           ${formatMode(plan.mode)}`,
    `  Scope:          ${options.filter} · language ${options.languages.join(", ")} · recommendation ${options.reviewType} · purchase ${options.purchaseType}`,
    `  Stored locally: ${formatCount(storedAtStart)} reviews for this app`,
  ];
  if (plan.savedEstimate !== undefined && plan.savedEstimate >= 0) {
    lines.push(
      `  Steam estimate: ~${formatCount(plan.savedEstimate)} matching reviews (last fetch)`,
    );
  }
  lines.push(
    `  Run limit:      ${options.limit === 0 ? "Unlimited" : formatCount(options.limit)}`,
    `  Request delay:  ${formatCount(options.delayMs)} ms`,
    `  Database:       ${options.dbPath}`,
  );
  if (options.exportPath !== undefined) {
    lines.push(
      `  Export:         ${options.exportPath} (all stored reviews for this app, after successful fetch)`,
    );
  }
  lines.push("--------------------------------------------------");
  return lines;
}

export function createProgressState(
  startTime: number,
  storedMatchingAtStart: number,
): ProgressState {
  return {
    startTime,
    samples: [
      { time: startTime, completed: storedMatchingAtStart, fetched: 0 },
    ],
    sawLiveEstimate: false,
  };
}

export function calculateProgress(
  previous: ProgressState,
  input: PageProgressInput,
): { state: ProgressState; messages: string[] } {
  const {
    options,
    plan,
    page,
    batch,
    run,
    completed,
    now,
    isLastPageFromApi,
    interrupted,
  } = input;
  const messages: string[] = [];
  let sawLiveEstimate = previous.sawLiveEstimate;
  if (
    !sawLiveEstimate &&
    page.totalMatching !== undefined &&
    page.totalMatching >= 0
  ) {
    sawLiveEstimate = true;
    if (page.totalMatching !== plan.savedEstimate) {
      messages.push(
        `Steam estimate: ~${formatCount(page.totalMatching)} matching reviews`,
      );
    }
  }

  const pageLog =
    `[Page ${page.pageNumber}] Fetched ${formatCount(page.fetchedCount)}` +
    ` (+${formatCount(batch.inserted)} new, ${formatCount(batch.updated)} updated, ${formatCount(batch.unchanged)} unchanged)`;
  if (options.refresh) {
    const elapsed = ((now - previous.startTime) / 1000).toFixed(1);
    messages.push(`${pageLog} | ${elapsed}s elapsed`);
    return { state: { ...previous, sawLiveEstimate }, messages };
  }

  const samples = [
    ...previous.samples,
    { time: now, completed, fetched: run.totalYielded },
  ].slice(-(ETA_WINDOW_PAGES + 1));
  const target = options.limit || (run.lastTotalMatching ?? plan.savedEstimate);
  const label = plan.trackStored
    ? "stored"
    : options.limit > 0
      ? "fetched this run"
      : "scanned this run";
  let progress = `${formatCount(completed)} ${label}`;
  if (target !== undefined && target > 0) {
    const percent = ((completed / target) * 100).toFixed(1);
    progress += options.limit > 0 ? ` (${percent}%)` : ` (~${percent}%)`;
  }

  const oldestSample = samples[0]!;
  const gained = completed - oldestSample.completed;
  const fetched = run.totalYielded - oldestSample.fetched;
  const elapsedSeconds = (now - oldestSample.time) / 1000;
  // Coverage advances slowly when a resumed run mostly encounters reviews already in SQLite.
  if (
    target !== undefined &&
    target > completed &&
    run.pagesFetched >= ETA_WINDOW_PAGES &&
    gained > 0 &&
    gained * 2 >= fetched &&
    elapsedSeconds > 0 &&
    page.reviews.length > 0 &&
    !isLastPageFromApi &&
    !interrupted
  ) {
    const secondsRemaining = ((target - completed) * elapsedSeconds) / gained;
    progress += ` | ETA ~${formatEta(secondsRemaining)}`;
  }
  messages.push(`${pageLog} | ${progress}`);

  return { state: { ...previous, samples, sawLiveEstimate }, messages };
}

export function formatFetchSummary(
  options: FetchCommandOptions,
  summary: FetchCommandSummary,
  elapsedMs: number,
): string[] {
  const elapsedSeconds = (elapsedMs / 1000).toFixed(2);
  const lines = ["--------------------------------------------------"];
  if (summary.interrupted) {
    lines.push(
      `Paused cleanly after ${elapsedSeconds}s (progress saved in SQLite).`,
    );
    lines.push(
      "Re-run the same command to resume from the last committed page.",
    );
  } else {
    lines.push(`Completed in ${elapsedSeconds}s.`);
  }
  lines.push(
    `Run summary:   +${summary.inserted} new, ~${summary.updated} updated, =${summary.unchanged} unchanged`,
    `Total in DB:   ${summary.totalInDbForApp} reviews for App ID ${options.appid}`,
    `Database file: ${options.dbPath}`,
  );
  return lines;
}
