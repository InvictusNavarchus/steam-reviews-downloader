import { stripANSI } from "bun";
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
  const url = new URL("https://store.steampowered.com/api/appdetails");
  url.search = new URLSearchParams({ appids: String(appid), l: "english", filters: "basic" }).toString();
  const timeout = AbortSignal.timeout(5_000);

  try {
    const response = await fetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (!response.ok) return null;

    const result = storeResponseSchema.safeParse(await response.json());
    return result.success ? result.data[appid]?.data.name ?? null : null;
  } catch {
    return null;
  }
}
