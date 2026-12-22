import { stripANSI } from "bun";
import ky from "ky";
import { z } from "zod";

const appDetailsSchema = z.object({
  success: z.literal(true),
  data: z.object({ name: z.string().trim().min(1) }),
});
const storeResponseSchema = z.record(z.string(), appDetailsSchema);

export function formatAppName(name: string | null): string | null {
  return (
    stripANSI(name ?? "")
      .replace(/[\s\p{Cc}]+/gu, " ")
      .trim() || null
  );
}

export async function fetchAppName(
  appid: number,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const result = await ky
      .get("https://store.steampowered.com/api/appdetails", {
        searchParams: {
          appids: String(appid),
          l: "english",
          filters: "basic",
        },
        timeout: 10_000,
        totalTimeout: 30_000,
        retry: {
          limit: 2,
          retryOnTimeout: true,
          shouldRetry: ({ error }) => {
            // Ky does not recognize Bun's temporary DNS error as a network error.
            if (
              error instanceof TypeError &&
              "code" in error &&
              error.code === "EAI_AGAIN"
            ) {
              return true;
            }
            return undefined;
          },
        },
        signal,
      })
      .json(storeResponseSchema);

    const name = result[appid]?.data.name ?? null;
    if (name === null) {
      console.warn(
        `Could not look up the name for App ${appid}. Steam returned no app details.`,
      );
    }
    return name;
  } catch (error) {
    if (!signal?.aborted) {
      console.warn(
        `Could not look up the name for App ${appid}. ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return null;
  }
}
