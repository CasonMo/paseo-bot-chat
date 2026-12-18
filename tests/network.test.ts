import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  resultOrder: vi.fn(),
  autoSelectFamily: vi.fn(),
}));

vi.mock("node:dns", () => ({ setDefaultResultOrder: state.resultOrder }));
vi.mock("node:net", () => ({ setDefaultAutoSelectFamily: state.autoSelectFamily }));

beforeEach(() => {
  state.resultOrder.mockClear();
  state.autoSelectFamily.mockClear();
});

describe("outbound network configuration", () => {
  it("prefers IPv4 and keeps DNS order authoritative for the daemon's fetch", async () => {
    const { configureOutboundNetwork } = await import("../server/network");
    configureOutboundNetwork();
    expect(state.resultOrder).toHaveBeenCalledWith("ipv4first");
    expect(state.autoSelectFamily).toHaveBeenCalledWith(false);
  });
});
