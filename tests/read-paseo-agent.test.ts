import { describe, expect, it, vi } from "vitest";
vi.mock("../server/agent-contexts", () => ({
  listAgentContexts: async () => [{
    agentId: "agent-1",
    title: "Importer",
    provider: "codex",
    cwd: "/work",
    projectName: "App",
    workspaceName: "main",
    updatedAt: "now",
    summary: "full",
    recentSummary: "recent",
    summarySource: "local",
    importedAt: "now",
  }],
}));
vi.mock("../server/agent-timeline", () => ({
  fullAgentTimeline: async () => [
    { provider: "codex", item: { type: "user_message", text: "Build the importer" }, timestamp: "2026-12-08T00:00:00.000Z", seqStart: 1, seqEnd: 1 },
    { provider: "codex", item: { type: "assistant_message", text: "Done with the pagination fix" }, timestamp: "2026-12-08T00:00:01.000Z", seqStart: 2, seqEnd: 2 },
  ],
}));

import { readPaseoAgent } from "../server/tools/agent-context";

describe("read_paseo_agent tool", () => {
  it("returns matching excerpts from an imported source", async () => {
    const tool = readPaseoAgent as unknown as { run(input: { agent_id: string; query?: string }, caller: never): Promise<string> };
    const output = await tool.run({ agent_id: "agent-1", query: "pagination" }, { host: { requirePaseo: () => ({}) } } as never);
    expect(output).toContain("Source: Paseo agent agent-1 (Importer)");
    expect(output).toContain("pagination fix");
    expect(output).not.toContain("Build the importer");
  });

  it("rejects an agent id that was not imported", async () => {
    const tool = readPaseoAgent as unknown as { run(input: { agent_id: string }, caller: never): Promise<string> };
    await expect(tool.run({ agent_id: "other" }, { host: { requirePaseo: () => ({}) } } as never)).rejects.toThrow("not an imported context source");
  });
});
