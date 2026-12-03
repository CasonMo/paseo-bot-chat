import { describe, expect, it } from "vitest";
import { agentModeArgs } from "../server/agent-mode";
import { modeAppliesToAgent } from "../shared/bot";

describe("agent mode refresh", () => {
  it("targets the same daemon home and passes the agent and mode as plain arguments", () => {
    expect(agentModeArgs("agent-1", "full-access", "/Users/me/.paseo")).toEqual(["--home", "/Users/me/.paseo", "agent", "mode", "agent-1", "full-access"]);
    expect(agentModeArgs("agent-1", "full-access", undefined)).toEqual(["agent", "mode", "agent-1", "full-access"]);
  });

  it("only syncs a bot's mode to a chat on the same provider that supports it", () => {
    const bot = { provider: "codex", modeId: "full-access" };
    expect(modeAppliesToAgent({ provider: "codex", availableModes: [{ id: "full-access" }] }, bot)).toBe(true);
    expect(modeAppliesToAgent({ provider: "claude", availableModes: [{ id: "bypassPermissions" }] }, bot)).toBe(false);
    expect(modeAppliesToAgent({ provider: "codex", availableModes: [{ id: "default" }] }, bot)).toBe(false);
  });
});
