import { EventEmitter } from "node:events";
import { getDefaultResultOrder } from "node:dns";
import { getDefaultAutoSelectFamily } from "node:net";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock("node:https", () => ({ request: mocks.request }));
vi.mock("node:dns", async (original) => ({ ...await original<typeof import("node:dns")>(), lookup: mocks.lookup }));

describe("Telegram HTTPS", () => {
  it("prefers IPv4 for Telegram only and retains fallback", async () => {
    const defaults = [getDefaultResultOrder(), getDefaultAutoSelectFamily()];
    const { telegramRequest } = await import("../server/telegram-network");
    const end = vi.fn();
    const req = Object.assign(new EventEmitter(), { end });
    mocks.request.mockReturnValue(req);
    const result = telegramRequest("https://api.telegram.org/example", { body: "{}" });
    const options = mocks.request.mock.calls[0]![1];
    expect(options.autoSelectFamily).toBe(true);
    const callback = vi.fn();
    options.lookup("api.telegram.org", { all: true }, callback);
    expect(mocks.lookup).toHaveBeenCalledWith("api.telegram.org", { all: true, order: "ipv4first" }, callback);
    expect([getDefaultResultOrder(), getDefaultAutoSelectFamily()]).toEqual(defaults);
    expect(end).toHaveBeenCalledWith("{}");
    const response = Object.assign(new EventEmitter(), { statusCode: 200 });
    mocks.request.mock.calls[0]![2](response);
    response.emit("data", Buffer.from("{}"));
    response.emit("end");
    req.emit("close");
    expect(await (await result).json()).toEqual({});
  });
});
