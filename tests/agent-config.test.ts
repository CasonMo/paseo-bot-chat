import { describe, expect, it } from "vitest";
import { daemonEndpoint, planAgentConfig } from "../server/agent-config";

describe("daemonEndpoint", () => {
  it("prefers the owner socket and falls back to a credentialed listen address", () => {
    expect(daemonEndpoint({ ownerEndpoint: "/tmp/example-owner.sock", listen: "127.0.0.1:6767" })).toEqual({
      address: "/tmp/example-owner.sock",
      localCredentialRequired: false,
    });
    expect(daemonEndpoint({ listen: "127.0.0.1:6767" })).toEqual({
      address: "127.0.0.1:6767",
      localCredentialRequired: true,
    });
    expect(daemonEndpoint({})).toBeNull();
  });
});

describe("planAgentConfig", () => {
  const bot = { provider: "codex", model: "glm-5", thinkingOptionId: "max" };

  it("updates same-provider chats and leaves other providers and archives alone", () => {
    const plan = planAgentConfig([
      { id: "old-model", provider: "codex", model: "deepseek-v4", thinkingOptionId: "max" },
      { id: "other-provider", provider: "claude", model: "claude-sonnet-5", thinkingOptionId: null },
      { id: "current", provider: "codex", model: "glm-5", thinkingOptionId: "max" },
      { id: "archived", provider: "codex", model: "deepseek-v4", thinkingOptionId: "max", archivedAt: "2026-01-01T00:00:00Z" },
    ], bot);
    expect(plan.apply.map((agent) => agent.id)).toEqual(["old-model"]);
    expect(plan.skipped.map((agent) => agent.id)).toEqual(["other-provider"]);
    expect(plan.unchanged).toBe(1);
  });

  it("updates thinking even when the model already matches", () => {
    const plan = planAgentConfig([{ id: "same-model", provider: "codex", model: "glm-5", thinkingOptionId: "low" }], bot);
    expect(plan.apply.map((agent) => agent.id)).toEqual(["same-model"]);
  });
});
