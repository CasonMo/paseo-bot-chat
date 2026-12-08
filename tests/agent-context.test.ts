import { describe, expect, it } from "vitest";
import { contextSeedText, type AgentContextSource } from "../shared/agent-context";
import { buildAgentContext, summarizeTimeline } from "../client/agent-context";
import type { StreamEntry } from "../client/chat/stream/model";
import type { PaseoApi } from "../client/paseo";

const entry = (seq: number, item: StreamEntry["item"], timestamp = `2026-12-08T00:00:0${seq}.000Z`): StreamEntry => ({ provider: "codex", item, timestamp, seqStart: seq, seqEnd: seq });

describe("agent context summary", () => {
  it("summarizes all requests and keeps a more detailed recent digest", () => {
    const entries = [
      entry(1, { type: "user_message", text: "Build the importer" }),
      entry(2, { type: "assistant_message", text: "I added the project picker." }),
      entry(3, { type: "user_message", text: "Now fix the bug in the agent list." }),
      entry(4, { type: "assistant_message", text: "Fixed the pagination bug and tested it." }),
    ];
    const result = summarizeTimeline(entries);
    expect(result.summary).toContain("2 user turns");
    expect(result.summary).toContain("Build the importer");
    expect(result.summary).toContain("Now fix the bug");
    expect(result.recentSummary).toContain("Now fix the bug");
    expect(result.recentSummary).toContain("Fixed the pagination bug");
  });

  it("prefixes every source block with its Paseo agent id", () => {
    const sources: AgentContextSource[] = [
      { agentId: "agent-1", title: "Importer", provider: "codex", cwd: "/work/app", projectName: "App", workspaceName: "main", updatedAt: "now", summary: "full digest", recentSummary: "recent digest", summarySource: "ai", importedAt: "now" },
      { agentId: "agent-2", title: "Reviewer", provider: "claude", cwd: "/work/app", projectName: "App", workspaceName: "main", updatedAt: "now", summary: "full two", recentSummary: "recent two", summarySource: "local", importedAt: "now" },
    ];
    const text = contextSeedText(sources);
    expect(text).toContain("[Source: Paseo agent agent-1]");
    expect(text).toContain("Full timeline:\nfull digest");
    expect(text).toContain("Recent timeline:\nrecent two");
    expect(text).toContain("[Source: Paseo agent agent-2]");
  });

  it("uses a temporary AI agent for the final compression", async () => {
    const entries = [
      entry(1, { type: "user_message", text: "Build the importer" }),
      entry(2, { type: "assistant_message", text: "Added it" }),
    ];
    const api = {
      providers: { snapshot: async () => ({ entries: [{ provider: "codex", models: [{ id: "model-1", isDefault: true }] }] }) },
      agents: {
        create: async () => ({ id: "summary-agent" }),
        ref: (id: string) => id === "summary-agent"
          ? { waitForFinish: async () => ({ status: "idle", lastMessage: "<full>AI full</full><recent>AI recent</recent>", error: null }), archive: async () => ({}) }
          : { timeline: { refetch: async () => ({ entries, hasOlder: false, startCursor: null, error: null }) } },
      },
    } as unknown as PaseoApi;
    const result = await buildAgentContext(api, { agentId: "source-agent", title: "Importer", provider: "codex", cwd: "/work", projectName: "App", workspaceName: "main", updatedAt: "now" }, { provider: "codex", model: null });
    expect(result.summarySource).toBe("ai");
    expect(result.summary).toBe("AI full");
    expect(result.recentSummary).toBe("AI recent");
  });

  it("falls back to the local digest when the AI ignores the output format", async () => {
    const entries = [
      entry(1, { type: "user_message", text: "Build the importer" }),
      entry(2, { type: "assistant_message", text: "Added it" }),
    ];
    const api = {
      providers: { snapshot: async () => ({ entries: [{ provider: "codex", models: [{ id: "model-1", isDefault: true }] }] }) },
      agents: {
        create: async () => ({ id: "summary-agent" }),
        ref: (id: string) => id === "summary-agent"
          ? { waitForFinish: async () => ({ status: "idle", lastMessage: "I can only help with code.", error: null }), archive: async () => ({}) }
          : { timeline: { refetch: async () => ({ entries, hasOlder: false, startCursor: null, error: null }) } },
      },
    } as unknown as PaseoApi;
    const result = await buildAgentContext(api, { agentId: "source-agent", title: "Importer", provider: "codex", cwd: "/work", projectName: "App", workspaceName: "main", updatedAt: "now" }, { provider: "codex", model: null });
    expect(result.summarySource).toBe("local");
    expect(result.summary).toContain("Build the importer");
  });

  it("caps the combined seed message", () => {
    const sources: AgentContextSource[] = Array.from({ length: 10 }, (_, index) => ({
      agentId: `agent-${index}`,
      title: "Source",
      provider: "codex",
      cwd: "/work",
      projectName: "App",
      workspaceName: "main",
      updatedAt: "now",
      summary: "x".repeat(40_000),
      recentSummary: "y".repeat(40_000),
      summarySource: "ai",
      importedAt: "now",
    }));
    const text = contextSeedText(sources);
    expect(text.length).toBeLessThanOrEqual(90_100);
    expect(text).toContain("Context truncated");
  });
});
