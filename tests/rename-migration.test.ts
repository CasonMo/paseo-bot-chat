import { mkdir, mkdtemp, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { migrateRenamedPluginData, migrateRenamedPluginSettings, pluginDataPath } from "../server/bot-home";

const original = process.env.PASEO_HOME;
const homes: string[] = [];

async function home(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "paseo-bot-chat-rename-"));
  homes.push(directory);
  process.env.PASEO_HOME = directory;
  return directory;
}

afterEach(async () => {
  if (original === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = original;
  await Promise.all(homes.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("renaming paseo-bot-team to paseo-bot-chat", () => {
  it("moves the old data folder and links it for existing workspaces", async () => {
    const root = await home();
    const legacy = join(root, "plugin-data", "paseo-bot-team");
    await mkdir(legacy, { recursive: true });
    await writeFile(join(legacy, "composio.json"), "{}");

    migrateRenamedPluginData();

    expect(await readFile(join(pluginDataPath(), "composio.json"), "utf8")).toBe("{}");
    expect(await readlink(legacy)).toBe(pluginDataPath());
  });

  it("copies the old settings before the first read", async () => {
    const root = await home();
    const state = { version: 3, values: { bots: [{ id: "bot-1" }], history: [] } };
    await mkdir(join(root, "plugin-settings", "paseo-bot-team"), { recursive: true });
    await writeFile(join(root, "plugin-settings", "paseo-bot-team", "bots.json"), JSON.stringify(state));

    migrateRenamedPluginSettings();

    expect(JSON.parse(await readFile(join(root, "plugin-settings", "paseo-bot-chat", "bots.json"), "utf8"))).toEqual(state);
  });

  it("never touches another plugin's data or settings", async () => {
    const root = await home();
    const data = join(root, "plugin-data", "unrelated-plugin");
    const settings = join(root, "plugin-settings", "unrelated-plugin");
    await mkdir(data, { recursive: true });
    await mkdir(settings, { recursive: true });
    await writeFile(join(data, "state.json"), '{"state":true}');
    const saved = { version: 1, values: { bots: [{ id: "other-plugin" }] } };
    await writeFile(join(settings, "bots.json"), JSON.stringify(saved));

    migrateRenamedPluginData();
    migrateRenamedPluginSettings();

    expect(await readFile(join(data, "state.json"), "utf8")).toBe('{"state":true}');
    await expect(readlink(data)).rejects.toThrow();
    await expect(readFile(join(root, "plugin-settings", "paseo-bot-chat", "bots.json"), "utf8")).rejects.toThrow();
    expect(JSON.parse(await readFile(join(settings, "bots.json"), "utf8"))).toEqual(saved);
  });

  it("never overwrites bots already saved under the new id", async () => {
    const root = await home();
    const current = { version: 3, values: { bots: [{ id: "new-bot" }] } };
    await mkdir(join(root, "plugin-settings", "paseo-bot-team"), { recursive: true });
    await mkdir(join(root, "plugin-settings", "paseo-bot-chat"), { recursive: true });
    await writeFile(join(root, "plugin-settings", "paseo-bot-team", "bots.json"), JSON.stringify({ version: 3, values: { bots: [{ id: "old-bot" }] } }));
    await writeFile(join(root, "plugin-settings", "paseo-bot-chat", "bots.json"), JSON.stringify(current));

    migrateRenamedPluginSettings();

    expect(JSON.parse(await readFile(join(root, "plugin-settings", "paseo-bot-chat", "bots.json"), "utf8"))).toEqual(current);
  });
});
