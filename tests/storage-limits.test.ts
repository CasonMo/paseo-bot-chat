import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pluginDataPath } from "../server/bot-home";
import { readChatQueue, writeChatQueue } from "../server/chat-queue";
import { saveAgentContexts, listAgentContexts } from "../server/agent-contexts";
import { jsonStore } from "../server/json-store";
import { chatQueuePutRpc, agentContextsSaveRpc } from "../shared/rpc";
import { NOW } from "./helpers";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "bot-chat-storage-"));
  vi.stubEnv("PASEO_HOME", dir);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

it("checks the final encoded bytes and keeps the last good file after overflow", async () => {
  const store = jsonStore(
    () => join(dir, "small.json"),
    6,
    String,
    () => "",
    "test storage",
  );
  const save = (value: string) => store.update(() => ({ next: value, result: undefined }));
  await save("test");
  await expect(save("测试")).rejects.toThrow("Not enough space");
  expect(await store.read()).toBe("test");
  await save("ok");
  expect(await store.read()).toBe("ok");
});

it("several legal queues should remain readable", async () => {
  const data = "A".repeat(12000000);
  for (let i = 0; i < 3; i++) {
    const { key, items } = chatQueuePutRpc.input.parse({
      key: "room-" + i,
      items: [0, 1].map((j) => ({
        id: "msg-" + j,
        text: "demo",
        attachments: [{ kind: "image", id: "example-" + j, name: "demo.png", mimeType: "image/png", size: 9000000, data }],
      })),
    });
    await writeChatQueue(key, items);
  }
  expect((await stat(join(pluginDataPath(), "chat-queues.json"))).size).toBeGreaterThan(64 * 1024 * 1024);
  expect(await readChatQueue("room-0")).toHaveLength(2);
  await writeChatQueue("room-0", []);
  expect(await readChatQueue("room-0")).toEqual([]);
}, 20000);

it("several legal context imports should remain readable", async () => {
  const summary = "合成文本".repeat(3750);
  for (let n = 0; n < 2; n++) {
    const { sources } = agentContextsSaveRpc.input.parse({
      sources: Array.from({ length: 50 }, (_, i) => ({
        agentId: "demo-" + n + "-" + i,
        title: "Demo",
        provider: "demo",
        cwd: "",
        projectName: "Demo",
        workspaceName: "Demo",
        updatedAt: NOW,
        summary,
        recentSummary: summary,
        importedAt: NOW,
      })),
    });
    await saveAgentContexts(sources);
  }
  expect((await stat(join(pluginDataPath(), "agent-contexts.json"))).size).toBeGreaterThan(8000000);
  expect(await listAgentContexts()).toHaveLength(100);
});
