import { lookup } from "node:dns";
import { request, type RequestOptions } from "node:https";

export function telegramRequest(url: string, init: RequestInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    const options: RequestOptions & { autoSelectFamily: boolean } = {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: init.signal ?? undefined,
      autoSelectFamily: true,
      lookup: (hostname, options, callback) => lookup(hostname, { ...options, order: "ipv4first" }, callback),
    };
    const req = request(url, options, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("error", reject);
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 8_000_000) response.destroy(new Error("Telegram response too large."));
        else chunks.push(chunk);
      });
      response.on("end", () => {
        const status = response.statusCode ?? 502;
        resolve(new Response(status === 204 || status === 205 || status === 304 ? null : Buffer.concat(chunks), { status }));
      });
    });
    const timeout = setTimeout(() => req.destroy(new Error("Telegram request timed out.")), url.endsWith("/getUpdates") ? 45_000 : 10_000);
    timeout.unref?.();
    req.on("close", () => clearTimeout(timeout));
    req.on("error", reject);
    req.end(init.body);
  });
}
