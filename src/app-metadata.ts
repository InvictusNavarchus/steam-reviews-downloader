import { stripANSI } from "bun";
import ky from "ky";
import { z } from "zod";

const appDetailsSchema = z.object({
  success: z.literal(true),
  data: z.object({ name: z.string().trim().min(1) }),
});
const storeResponseSchema = z.record(z.string(), appDetailsSchema);

export function formatAppName(name: string | null): string | null {
  return stripANSI(name ?? "").replace(/[\s\p{Cc}]+/gu, " ").trim() || null;
}

export async function fetchAppName(appid: number, signal?: AbortSignal): Promise<string | null> {
  try {
    const result = await ky
      .get("https://store.steampowered.com/api/appdetails", {
        searchParams: {
          appids: String(appid),
          l: "english",
          filters: "basic",
        },
        totalTimeout: 5_000,
        retry: 0,
        signal,
      })
      .json(storeResponseSchema);

    return result[appid]?.data.name ?? null;
  } catch {
    return null;
  }
}
