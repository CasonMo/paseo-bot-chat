import { JEV_TIMEOUT_MS } from "../shared/room-routing";

const MAX_RESPONSE_BYTES = 64 * 1024;

export type BoundedJsonResult =
  | { ok: true; json: unknown }
  | { ok: false; reason: "timeout" | "http" | "invalid" };

function isTimeout(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === "TimeoutError" || name === "AbortError";
}

/** POSTs JSON once without redirects, with a timeout and a streaming response byte cap. */
export async function postBoundedJson(
  endpoint: string,
  apiKey: string,
  body: unknown,
  fetchImpl: typeof fetch,
  options: { timeoutMs?: number; maxBytes?: number } = {},
): Promise<BoundedJsonResult> {
  const timeoutMs = options.timeoutMs ?? JEV_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? MAX_RESPONSE_BYTES;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    let response: Response;
    try {
      response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: controller.signal,
      });
    } catch (error) {
      return { ok: false, reason: controller.signal.aborted || isTimeout(error) ? "timeout" : "http" };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, reason: "http" };
    }
    if (!response.body) return { ok: false, reason: "invalid" };
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBytes) {
          controller.abort();
          return { ok: false, reason: "invalid" };
        }
        chunks.push(value);
      }
    } catch (error) {
      return { ok: false, reason: controller.signal.aborted || isTimeout(error) ? "timeout" : "invalid" };
    } finally {
      await reader.cancel().catch(() => {});
    }
    if (!bytes) return { ok: false, reason: "invalid" };
    const text = Buffer.concat(chunks).toString("utf8");
    try {
      return { ok: true, json: JSON.parse(text) as unknown };
    } catch {
      return { ok: false, reason: "invalid" };
    }
  } finally {
    clearTimeout(timer);
  }
}
