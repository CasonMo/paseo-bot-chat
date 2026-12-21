import { createHostClient } from "@getpaseo/client/node";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { BOT_LABEL, type Bot } from "../shared/bot";

export interface ConfigurableAgent {
  id: string;
  provider: string;
  model: string | null;
  thinkingOptionId?: string | null;
  archivedAt?: string | null;
}

export interface AgentConfigPlan {
  apply: ConfigurableAgent[];
  skipped: ConfigurableAgent[];
  unchanged: number;
}

/** Same-provider chats follow the bot's model; a provider change only affects new chats. */
export function planAgentConfig(agents: readonly ConfigurableAgent[], bot: Pick<Bot, "provider" | "model" | "thinkingOptionId">): AgentConfigPlan {
  const apply: ConfigurableAgent[] = [];
  const skipped: ConfigurableAgent[] = [];
  let unchanged = 0;
  for (const agent of agents) {
    if (agent.archivedAt) continue;
    if (agent.provider !== bot.provider) {
      skipped.push(agent);
      continue;
    }
    if ((agent.model ?? null) === (bot.model ?? null) && (agent.thinkingOptionId ?? null) === (bot.thinkingOptionId ?? null)) {
      unchanged += 1;
      continue;
    }
    apply.push(agent);
  }
  return { apply, skipped, unchanged };
}

export interface SyncAgentConfigResult {
  updated: number;
  skipped: number;
  failed: number;
  error: "no-provider" | "remote-host" | "daemon-unreachable" | "credential-missing" | "unexpected" | null;
  detail: string | null;
}

const failure = (error: NonNullable<SyncAgentConfigResult["error"]>, detail: string | null = null): SyncAgentConfigResult => ({ updated: 0, skipped: 0, failed: 0, error, detail });

export interface DaemonEndpoint {
  address: string;
  localCredentialRequired: boolean;
}

export function daemonEndpoint(lock: { listen?: unknown; ownerEndpoint?: unknown }): DaemonEndpoint | null {
  if (typeof lock.ownerEndpoint === "string" && lock.ownerEndpoint) {
    return { address: lock.ownerEndpoint, localCredentialRequired: false };
  }
  if (typeof lock.listen === "string" && lock.listen) {
    return { address: lock.listen, localCredentialRequired: true };
  }
  return null;
}

function readDaemonEndpoint(home: string): DaemonEndpoint | null {
  try {
    const lock = JSON.parse(readFileSync(join(home, "paseo.pid"), "utf8")) as { listen?: unknown; ownerEndpoint?: unknown };
    return daemonEndpoint(lock);
  } catch {
    return null;
  }
}

/** The loopback token the CLI uses; it never leaves this process or appears in errors. */
function readLocalCredential(home: string): string | null {
  try {
    const token = readFileSync(join(home, "local-credential"), "utf8").trim();
    return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
  } catch {
    return null;
  }
}

/** Applies the bot's model and thinking to every existing chat of the bot on this host. */
export async function syncBotAgentConfig(bot: Bot): Promise<SyncAgentConfigResult> {
  if (!bot.provider) return failure("no-provider");
  if (bot.hostId) return failure("remote-host");
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const endpoint = readDaemonEndpoint(home);
  if (!endpoint) return failure("daemon-unreachable");
  const credential = endpoint.localCredentialRequired ? readLocalCredential(home) : null;
  if (endpoint.localCredentialRequired && !credential) return failure("credential-missing");
  const client = createHostClient(endpoint.address, {
    clientId: "paseo-bot-chat-agent-config",
    ...(credential ? { localCredential: () => credential } : {}),
    connectTimeoutMs: 5_000,
    reconnect: { enabled: false },
  });
  try {
    await client.connect();
    const agents: ConfigurableAgent[] = [];
    let cursor: string | null = null;
    const cursors = new Set<string>();
    let listingFailed = false;
    do {
      const page: Awaited<ReturnType<typeof client.fetchAgents>> = await client.fetchAgents({
        filter: { labels: { [BOT_LABEL]: bot.id }, includeArchived: false, includeBackground: true },
        includeBackground: true,
        page: { limit: 200, ...(cursor ? { cursor } : {}) },
      });
      for (const { agent } of page.entries) {
        agents.push({ id: agent.id, provider: agent.provider, model: agent.model, thinkingOptionId: agent.thinkingOptionId, archivedAt: agent.archivedAt });
      }
      cursor = page.pageInfo?.hasMore ? page.pageInfo.nextCursor : null;
      if (page.pageInfo?.hasMore && (!cursor || cursors.has(cursor))) {
        listingFailed = true;
        cursor = null;
      } else if (cursor) {
        cursors.add(cursor);
      }
    } while (cursor);
    const plan = planAgentConfig(agents, bot);
    let updated = 0;
    let failed = listingFailed ? 1 : 0;
    for (const agent of plan.apply) {
      try {
        await client.applyAgentConfig(agent.id, { modelId: bot.model ?? null, thinkingOptionId: bot.thinkingOptionId ?? null });
        updated += 1;
      } catch {
        failed += 1;
      }
    }
    return { updated, skipped: plan.skipped.length, failed, error: null, detail: null };
  } catch (error) {
    return failure("unexpected", error instanceof Error ? error.message : String(error));
  } finally {
    await client.close().catch(() => {});
  }
}
