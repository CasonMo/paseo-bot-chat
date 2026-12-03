import { randomUUID } from "node:crypto";
import { access, cp, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { botSettings, type BotSettingsValues, type GroupChat, type GroupChatThread } from "../shared/bot";
import { botDataPath, botsHomePath, pluginDataPath } from "./bot-home";

const LegacyGroupChatSchema = z.object({
  id: z.string(),
  name: z.string(),
  groupId: z.string().nullable().default(null),
  members: z.array(z.object({ botId: z.string(), agentId: z.string().nullable().default(null) })).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const envelope = z.object({ version: z.number().optional(), values: z.record(z.string(), z.unknown()) });

function paseoHome(): string {
  return process.env.PASEO_HOME || join(homedir(), ".paseo");
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** Old room records become one thread with their existing agent ids. */
export function migrateLegacyGroupChats(raw: unknown): GroupChat[] {
  const parsed = z.array(LegacyGroupChatSchema).safeParse(raw);
  if (!parsed.success) return [];
  return parsed.data.flatMap((chat) => {
    if (chat.members.length === 0) return [];
    const thread: GroupChatThread = {
      id: randomUUID(),
      title: "导入的话题",
      members: chat.members.map((member) => ({ botId: member.botId, agentId: member.agentId })),
      createdAt: chat.createdAt,
      updatedAt: chat.updatedAt,
    };
    return [{
      id: chat.id,
      name: chat.name,
      groupId: chat.groupId,
      members: chat.members.map((member) => ({ botId: member.botId })),
      threads: [thread],
      createdAt: chat.createdAt,
      updatedAt: chat.updatedAt,
    }];
  });
}

export interface LegacyImportResult {
  ok: boolean;
  error: string | null;
  values: Pick<BotSettingsValues, "bots" | "groups" | "groupChats" | "library" | "defaults" | "presets"> | null;
  counts: { bots: number; groups: number; rooms: number };
}

/**
 * Copies the sibling paseo-bots settings and bot folders into Bot Chat. The old
 * installation is only read, never changed.
 */
export async function importFromPaseoBots(current: BotSettingsValues): Promise<LegacyImportResult> {
  const none = { bots: 0, groups: 0, rooms: 0 };
  if (current.bots.some((bot) => !bot.isAdmin)) return { ok: false, error: "Bot Chat already has bots; import only runs on an installation with just the global admin.", values: null, counts: none };
  const home = paseoHome();
  const settingsPath = join(home, "plugin-settings", "paseo-bots", "bots.json");
  let raw: unknown;
  try {
    const parsed = envelope.parse(JSON.parse(await readFile(settingsPath, "utf8")));
    raw = parsed.values;
  } catch {
    return { ok: false, error: "No readable paseo-bots settings were found on this host.", values: null, counts: none };
  }
  const source = raw as { bots?: unknown; groups?: unknown; library?: unknown; defaults?: unknown; presets?: unknown; groupChats?: unknown };
  let values: BotSettingsValues;
  try {
    values = botSettings.schema.parse({
      bots: source.bots ?? [],
      groups: source.groups ?? [],
      groupChats: migrateLegacyGroupChats(source.groupChats),
      library: source.library,
      defaults: source.defaults,
      presets: source.presets,
      history: [],
    });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "The paseo-bots settings could not be read.", values: null, counts: none };
  }
  if (values.bots.length === 0) return { ok: false, error: "The paseo-bots installation has no bots.", values: null, counts: none };

  const oldData = join(home, "plugin-data", "paseo-bots");
  await Promise.all(values.bots.map(async (bot) => {
    const from = join(oldData, "shared", "Bots", bot.id);
    const to = botDataPath(bot.id);
    if (await exists(from)) {
      if (!(await exists(to))) await cp(from, to, { recursive: true, force: false, errorOnExist: false }).catch(() => undefined);
    }
  }));
  const oldSkills = join(oldData, "library", "skills");
  const newSkills = join(pluginDataPath(), "library", "skills");
  if (await exists(oldSkills)) {
    if (!(await exists(newSkills))) await cp(oldSkills, newSkills, { recursive: true, force: false, errorOnExist: false }).catch(() => undefined);
  }

  return {
    ok: true,
    error: null,
    values: {
      bots: values.bots,
      groups: values.groups ?? [],
      groupChats: values.groupChats ?? [],
      library: values.library,
      defaults: values.defaults,
      presets: values.presets,
    },
    counts: { bots: values.bots.length, groups: (values.groups ?? []).length, rooms: (values.groupChats ?? []).length },
  };
}
