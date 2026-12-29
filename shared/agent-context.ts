import { z } from "zod";

/** One existing Paseo agent whose compressed timeline was imported into a room. */
export const AgentContextSourceSchema = z.object({
  agentId: z.string().min(1).max(200),
  title: z.string().max(200),
  provider: z.string().max(200),
  cwd: z.string().max(1000),
  projectName: z.string().max(200),
  workspaceName: z.string().max(200),
  updatedAt: z.string().max(100),
  /** Digest of the whole timeline. */
  summary: z.string().max(40_000),
  /** More detailed digest of the latest turns. */
  recentSummary: z.string().max(40_000),
  /** Whether the final text came from an AI summarizer or the local fallback. */
  summarySource: z.enum(["ai", "local"]).default("local"),
  importedAt: z.string().max(100),
});
export type AgentContextSource = z.infer<typeof AgentContextSourceSchema>;

export const MAX_SEED_CHARS = 90_000;

/** Exact structured context-seed format produced by contextSeedText, anchored at the start of a message body. */
export function isContextSeedText(text: string): boolean {
  return /^(?:[^\n]{1,500}\n\n)?\[Source: Paseo agent [^\]\n]{1,200}\]\nFull timeline:\n[\s\S]*\n\nRecent timeline:/u.test(text);
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** The single room message that carries all selected agents' compressed context. */
export function contextSeedText(sources: readonly AgentContextSource[], intro = "以下是从已有 Paseo 会话压缩的上下文。需要更多细节时，可用 read_paseo_agent 按 agent id 回查。"): string {
  if (!sources.length) return "";
  const text = [
    intro,
    ...sources.map((source) => `[Source: Paseo agent ${source.agentId}]\nFull timeline:\n${clip(source.summary, 12_000)}\n\nRecent timeline:\n${clip(source.recentSummary, 8_000)}`),
  ].join("\n\n");
  if (text.length <= MAX_SEED_CHARS) return text;
  return `${text.slice(0, MAX_SEED_CHARS)}\n\n[Context truncated. Use read_paseo_agent with the agent ids above for missing details.]`;
}
