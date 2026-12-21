import type { AgentContextSource } from "../shared/agent-context";
import { providerSnapshotEntries } from "../shared/provider-snapshot";
import { buildRows, type StreamEntry, type StreamRow } from "./chat/stream/model";
import type { PaseoApi } from "./paseo";
import { fullTimeline } from "./useChat";

export interface AgentContextMeta {
  agentId: string;
  title: string;
  provider: string;
  cwd: string;
  projectName: string;
  workspaceName: string;
  updatedAt: string;
}

export interface SummarizerConfig {
  provider: string;
  model: string | null;
  modeId?: string | null;
  thinkingOptionId?: string | null;
}

type MessageRow = Extract<StreamRow, { kind: "user" | "assistant" }>;

function messageRows(rows: readonly StreamRow[]): MessageRow[] {
  return rows.filter((row): row is MessageRow => row.kind === "user" || row.kind === "assistant");
}

function toolRows(rows: readonly StreamRow[]): Extract<StreamRow, { kind: "tool" }>[] {
  const tools: Extract<StreamRow, { kind: "tool" }>[] = [];
  for (const row of rows) {
    if (row.kind === "tool") tools.push(row);
    else if (row.kind === "process") tools.push(...toolRows(row.rows));
  }
  return tools;
}

function clip(text: string, max: number): string {
  const value = text.trim();
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function sampleEvenly<T>(items: readonly T[], max: number): T[] {
  if (items.length <= max) return [...items];
  const picked: T[] = [];
  for (let index = 0; index < max; index++) picked.push(items[Math.round((index * (items.length - 1)) / (max - 1))]!);
  return [...new Set(picked)];
}

function summarizeFull(rows: readonly StreamRow[], entries: readonly StreamEntry[]): string {
  const messages = messageRows(rows);
  const users = messages.filter((row) => row.kind === "user");
  const assistants = messages.filter((row) => row.kind === "assistant");
  const tools = toolRows(rows);
  const counts = new Map<string, number>();
  for (const tool of tools) counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1);
  const first = entries[0]?.timestamp;
  const last = entries[entries.length - 1]?.timestamp;
  const requests = sampleEvenly(users, 40).map((row, index) => `${index + 1}. ${clip(row.text, 320)}`);
  const decisions = sampleEvenly(assistants, 12).map((row) => `- ${clip(row.text, 500)}`);
  const latest = assistants.slice(-3).map((row) => `- ${clip(row.text, 1200)}`);
  return [
    `Time range: ${first ? new Date(first).toISOString() : "unknown"} → ${last ? new Date(last).toISOString() : "unknown"}`,
    `Size: ${users.length} user turns, ${assistants.length} assistant replies, ${tools.length} tool calls, ${entries.length} timeline entries.`,
    users[0] ? `Goal:\n${clip(users[0].text, 2000)}` : "",
    requests.length ? `Key requests (sampled across the whole timeline):\n${requests.join("\n")}` : "",
    decisions.length ? `Key assistant states:\n${decisions.join("\n")}` : "",
    latest.length ? `Latest state:\n${latest.join("\n")}` : "",
    counts.size ? `Tools used: ${[...counts.entries()].sort((left, right) => right[1] - left[1]).slice(0, 15).map(([name, count]) => `${name}×${count}`).join(", ")}` : "",
  ].filter(Boolean).join("\n\n");
}

function summarizeRecent(rows: readonly StreamRow[]): string {
  const recent = messageRows(rows).slice(-10);
  if (!recent.length) return "No recent user or assistant messages.";
  return recent.map((row) => `${row.kind === "user" ? "User" : "Assistant"} (${new Date(row.timestamp).toISOString()}):\n${clip(row.text, 1600)}`).join("\n\n");
}

/** Builds the full and the recent digest from the projected timeline. */
export function summarizeTimeline(entries: readonly StreamEntry[]): { summary: string; recentSummary: string } {
  const rows = buildRows(entries, false);
  return { summary: summarizeFull(rows, entries), recentSummary: summarizeRecent(rows) };
}

async function resolveModel(api: PaseoApi, config: SummarizerConfig): Promise<string> {
  if (config.model) return config.model;
  const snapshot = await api.providers.snapshot();
  const entry = providerSnapshotEntries(snapshot).find((candidate) => candidate.provider === config.provider);
  const models = entry?.models ?? [];
  const model = models.find((candidate) => candidate.isDefault)?.id ?? models[0]?.id;
  if (!model) throw new Error(`No model is available for ${config.provider}.`);
  return model;
}

function summarizerPrompt(meta: AgentContextMeta, digest: { summary: string; recentSummary: string }): string {
  return [
    "Compress a coding-agent conversation for another AI that will continue the work.",
    "Return exactly two blocks and nothing else:",
    "<full>whole-timeline summary</full>",
    "<recent>detailed latest-turn summary</recent>",
    "The full block must preserve the goal, decisions, constraints, important files, failures and open tasks across the whole timeline.",
    "The recent block must preserve the latest user requests, current state and exact next steps in enough detail to continue.",
    "Do not invent anything. Keep each block under 6000 characters.",
    "",
    `Project: ${meta.projectName}`,
    `Workspace: ${meta.workspaceName || "(root)"}`,
    `Cwd: ${meta.cwd}`,
    `Agent: ${meta.title} (${meta.agentId})`,
    "",
    "FULL-TIMELINE DIGEST:",
    digest.summary,
    "",
    "RECENT-TIMELINE DIGEST:",
    digest.recentSummary,
  ].join("\n");
}

function parseSummary(text: string): { summary: string; recentSummary: string } | null {
  const full = /<full>([\s\S]*?)<\/full>/i.exec(text)?.[1]?.trim();
  const recent = /<recent>([\s\S]*?)<\/recent>/i.exec(text)?.[1]?.trim();
  if (!full || !recent) return null;
  return { summary: clip(full, 39_000), recentSummary: clip(recent, 39_000) };
}

async function aiSummarize(api: PaseoApi, meta: AgentContextMeta, digest: { summary: string; recentSummary: string }, config: SummarizerConfig): Promise<{ summary: string; recentSummary: string }> {
  const model = await resolveModel(api, config);
  const agent = await api.agents.create({
    config: {
      provider: `${config.provider}/${model}`,
      systemPrompt: "You are a precise summarizer. Follow the requested output format exactly. Never invent details.",
      ...(config.modeId ? { modeId: config.modeId } : {}),
      ...(config.thinkingOptionId ? { thinkingOptionId: config.thinkingOptionId } : {}),
    },
    cwd: meta.cwd || "/",
    prompt: summarizerPrompt(meta, digest),
    title: `Summarize · ${meta.title}`.slice(0, 200),
    background: true,
    labels: { "paseo-bot-chat.summary": "1" },
  });
  try {
    const result = await api.agents.ref(agent.id).waitForFinish(120_000);
    if (result.status !== "idle" || !result.lastMessage?.trim()) throw new Error(result.error ?? "The summarizer did not return a summary.");
    const summary = parseSummary(result.lastMessage);
    if (!summary) throw new Error("The summarizer did not return the requested two sections.");
    return summary;
  } finally {
    await api.agents.ref(agent.id).archive().catch(() => {});
  }
}

/** Reads the whole timeline and builds both the full and the recent digest. */
export async function buildAgentContext(api: PaseoApi, meta: AgentContextMeta, summarizer?: SummarizerConfig | null): Promise<AgentContextSource> {
  const entries = await fullTimeline(api, meta.agentId);
  const digest = summarizeTimeline(entries as unknown as StreamEntry[]);
  if (summarizer) {
    try {
      const ai = await aiSummarize(api, meta, digest, summarizer);
      return { ...meta, ...ai, summarySource: "ai", importedAt: new Date().toISOString() };
    } catch {
      // Keep the import usable when the configured summarizer provider is unavailable.
    }
  }
  return {
    ...meta,
    ...digest,
    summarySource: "local",
    importedAt: new Date().toISOString(),
  };
}
