import { describe, expect, it } from "vitest";
import { planAgentConfig } from "../server/agent-config";

describe("planAgentConfig", () => {
  const bot = { provider: "codex", model: "qlchat/GLM-5.3", thinkingOptionId: "max" };

  it("updates same-provider chats and leaves other providers and archives alone", () => {
    const plan = planAgentConfig([
      { id: "old-model", provider: "codex", model: "qlchat/deepseek", thinkingOptionId: "max" },
      { id: "other-provider", provider: "claude", model: "claude-sonnet-5", thinkingOptionId: null },
      { id: "current", provider: "codex", model: "qlchat/GLM-5.3", thinkingOptionId: "max" },
      { id: "archived", provider: "codex", model: "qlchat/deepseek", thinkingOptionId: "max", archivedAt: "2026-01-01T00:00:00Z" },
    ], bot);
    expect(plan.apply.map((agent) => agent.id)).toEqual(["old-model"]);
    expect(plan.skipped.map((agent) => agent.id)).toEqual(["other-provider"]);
    expect(plan.unchanged).toBe(1);
  });

  it("updates thinking even when the model already matches", () => {
    const plan = planAgentConfig([{ id: "same-model", provider: "codex", model: "qlchat/GLM-5.3", thinkingOptionId: "low" }], bot);
    expect(plan.apply.map((agent) => agent.id)).toEqual(["same-model"]);
  });
});
