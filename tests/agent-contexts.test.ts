import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentContextSource } from "../shared/agent-context";
import { listAgentContexts, saveAgentContexts } from "../server/agent-contexts";

const previousHome = process.env.PASEO_HOME;
let home: string;

beforeEach(async () => {
  const temporary = process.env.HS_TEMP || join(homedir(), "Temp");
  home = await mkdtemp(join(temporary, "paseo-agent-contexts-"));
  process.env.PASEO_HOME = home;
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

const source = (agentId: string, importedAt: string, summary = "summary"): AgentContextSource => ({
  agentId,
  title: agentId,
  provider: "codex",
  cwd: "/work",
  projectName: "App",
  workspaceName: "main",
  updatedAt: importedAt,
  summary,
  recentSummary: "recent",
  summarySource: "local",
  importedAt,
});

describe("imported agent contexts", () => {
  it("keeps the newest entry for each agent id", async () => {
    await saveAgentContexts([source("agent-1", "2026-12-08T00:00:00.000Z", "old"), source("agent-2", "2026-12-08T00:00:00.000Z")]);
    await saveAgentContexts([source("agent-1", "2026-12-08T01:00:00.000Z", "new")]);
    const sources = await listAgentContexts();
    expect(sources).toHaveLength(2);
    expect(sources.find((entry) => entry.agentId === "agent-1")?.summary).toBe("new");
  });
});
