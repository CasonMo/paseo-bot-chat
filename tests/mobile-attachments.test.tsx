import { readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { useEffect } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GroupChatPane } from "../client/GroupChatPane";
import { Composer } from "../client/chat/Composer";
import { MenuProvider } from "../client/ui/Menu";
import { AppI18n } from "../client/i18n";
import { botDataPath } from "../server/bot-home";
import { saveUpload } from "../server/uploads";
import { uploadRpc } from "../shared/rpc";
import { makeBot } from "./helpers";

const state = vi.hoisted(() => ({ platform: "ios", error: vi.fn(), send: vi.fn(), upload: vi.fn() }));
vi.mock("react-native", () => ({
  Platform: { get OS() { return state.platform; }, select: (options: Record<string, unknown>) => options[state.platform] ?? options.default },
  View: "View", Text: "Text", Image: "Image", Pressable: "Pressable", ActivityIndicator: "ActivityIndicator",
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}));
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (rpc: { name: string }) => rpc.name === "bots.upload" ? state.upload : vi.fn(),
  useSubscription: (contract: { name?: string }, _input: unknown, onEvent: (event: { items: unknown[] }) => void) => {
    useEffect(() => {
      if (contract?.name === "bots.chat-queue.watch") onEvent({ items: [] });
    }, [contract?.name]);
    return { status: "live" };
  },
  defineTranslations: (definition: object) => ({ ...definition, message: (key: string) => key }),
  useTranslation: () => ({ locale: "zh-CN" }),
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon", TextInput: "TextInput", ScrollView: "ScrollView", useToast: () => ({ error: state.error }),
  Modal: Object.assign(({ children }: { children: React.ReactNode }) => children, { Content: "ModalContent" }),
}));
vi.mock("../client/useBotSettings", () => ({ useBotSettings: () => ({ settings: { status: "loading" } }) }));
vi.mock("../client/useChat", () => ({ useChat: () => ({ entries: [], agent: { status: "idle", pendingPermissions: [] } }) }));
vi.mock("../client/data", () => ({ useBotHost: () => host }));
vi.mock("../client/GroupTasks", () => ({ useGroupTasks: () => ({}), TasksButton: "TasksButton" }));
vi.mock("../client/chat/composer/storage", () => ({ useDeviceStorage: () => storage }));
vi.mock("../client/typography", () => ({ ui: (size: number) => size, content: () => 14 }));
vi.mock("../client/Avatar", () => ({ Avatar: "Avatar" }));
vi.mock("../client/GroupChatAvatar", () => ({ GroupChatAvatar: "GroupChatAvatar" }));
vi.mock("../client/chat/stream/ui", () => ({ ScrollToBottomButton: "ScrollToBottomButton" }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const bot = makeBot();
const host = {
  key: "local", label: "Test", isLocal: true, online: true,
  api: { agents: { ref: () => ({ send: state.send, refresh: async () => ({ agent: { status: "idle" } }) }) } } as never,
};
const at = "2026-01-01";
const thread = { id: "topic", title: "Example", members: [{ botId: bot.id, agentId: "agent" }], createdAt: at, updatedAt: at };
const room = { id: "room", name: "Example", groupId: null, members: [{ botId: bot.id }], threads: [thread], createdAt: at, updatedAt: at };
const colors = { surface0: "#fff", surface1: "#eee", surface2: "#eee", border: "#ccc", accent: "#00f", foreground: "#111", foregroundMuted: "#444" } as never;
let storage: object;
let root: ReactTestRenderer;
let home: string;
class FileSystemFile {
  constructor(readonly uri: string) {}
  get size() { return statSync(fileURLToPath(this.uri)).size; }
  async base64() { return readFileSync(fileURLToPath(this.uri), "base64"); }
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "bot-chat-attachments-"));
  vi.stubEnv("PASEO_HOME", home);
  await mkdir(botDataPath(bot.id), { recursive: true });
  storage = { readItemSync: () => null, readItem: async () => null, subscribe: () => () => {}, writeItem: async () => {} };
  state.upload.mockImplementation((input) => saveUpload(uploadRpc.input.parse(input)));
  vi.useFakeTimers();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

function button(label: string) {
  return root.root.findByProps({ accessibilityLabel: label });
}

async function press(label: string) {
  await act(async () => {
    const uploads = state.upload.mock.calls.length;
    button(label).props.onPress();
    await vi.advanceTimersByTimeAsync(400);
    if (state.upload.mock.calls.length > uploads) await state.upload.mock.results.at(-1)?.value.catch(() => {});
  });
}

async function mount(kind: "room" | "private", platform: "ios" | "android") {
  state.platform = platform;
  const layout = { compact: true, platform };
  await act(async () => {
    root = create(<AppI18n><MenuProvider colors={colors} compact>
      {kind === "room" ? (
        <GroupChatPane colors={colors} layout={layout} bottomInset={0} bots={[bot]} groupChat={room} thread={thread}
          library={{ skills: [], mcpServers: [] }} localHost={{ id: "local", label: "Test" }} onThreads={async () => true} />
      ) : (
        <Composer colors={colors} layout={layout} bottomInset={0} bot={bot} host={host} agentId="agent" running={false} onStart={vi.fn()} />
      )}
    </MenuProvider></AppI18n>, { createNodeMock: () => ({ scrollToEnd() {} }) });
  });
}

describe.each(["room", "private"] as const)("%s mobile attachments", (kind) => {
  it.each(["ios", "android"] as const)("attaches a photo and an uploaded file through the %s plus menu and sends both", async (platform) => {
    const photo = join(home, "photo.png");
    const doc = join(home, "sample.pdf");
    const pixels = await readFile("assets/icon.png");
    const bytes = Buffer.from("%PDF-1.7 example");
    await writeFile(photo, pixels);
    await writeFile(doc, bytes);
    const getDocumentAsync = vi.fn(async () => ({ canceled: false, assets: [{ name: "sample.pdf", uri: pathToFileURL(doc).href, mimeType: "application/pdf" }] }));
    vi.stubGlobal("expo", { modules: {
      FileSystem: { FileSystemFile }, ExpoDocumentPicker: { getDocumentAsync },
      ExponentImagePicker: {
        requestMediaLibraryPermissionsAsync: async () => ({ granted: true }),
        launchImageLibraryAsync: async () => ({ canceled: false, assets: [{ uri: pathToFileURL(photo).href, fileSize: pixels.length }] }),
      },
    } });
    await mount(kind, platform);
    const plus = button("添加附件");
    const style = typeof plus.props.style === "function" ? plus.props.style({ pressed: false }) : plus.props.style;
    expect(style).toMatchObject({ width: 44, height: 44 });
    expect(plus.findByProps({ name: "Plus" }).props.size).toBe(20);
    await press("添加附件");
    expect(button("上传文件").props.accessibilityRole).toBe("menuitem");
    if (kind === "private") expect(button("粘贴文本")).toBeDefined();
    await press("添加图片");
    expect(button("移除图片附件").props.disabled).toBe(false);
    await press("添加附件");
    await press("上传文件");
    expect(button("移除文件附件").props.disabled).toBe(false);
    expect(getDocumentAsync).toHaveBeenCalledWith({ type: ["*/*"], multiple: true, copyToCacheDirectory: true });
    expect(state.send).not.toHaveBeenCalled();
    await press(kind === "room" ? "发送" : "发送消息");
    expect(state.error).not.toHaveBeenCalled();
    expect(state.send).toHaveBeenCalledTimes(1);
    const [, sent] = state.send.mock.calls[0]!;
    expect(sent.images).toHaveLength(1);
    expect(sent.images[0].mimeType).toBe("image/png");
    expect(Buffer.from(sent.images[0].data, "base64").equals(pixels)).toBe(true);
    expect(sent.attachments).toEqual([expect.objectContaining({ type: "uploaded_file", fileName: "sample.pdf", size: bytes.length })]);
    expect(await readFile(sent.attachments[0].path)).toEqual(bytes);
  });

  it("shows both actions without modules, reports denial, and ignores cancellations", async () => {
    await mount(kind, "ios");
    await press("添加附件");
    await press("上传文件");
    expect(state.error).toHaveBeenCalledWith(expect.stringContaining("当前版本"));
    vi.stubGlobal("expo", { modules: {
      FileSystem: { FileSystemFile }, ExpoDocumentPicker: { getDocumentAsync: async () => ({ canceled: true, assets: null }) },
      ExponentImagePicker: { requestMediaLibraryPermissionsAsync: async () => ({ granted: false }), launchImageLibraryAsync: vi.fn() },
    } });
    await press("添加附件");
    await press("添加图片");
    expect(state.error).toHaveBeenCalledWith(expect.stringContaining("照片"));
    await press("添加附件");
    await press("上传文件");
    expect(state.error).toHaveBeenCalledTimes(2);
    expect(state.upload).not.toHaveBeenCalled();
    expect(state.send).not.toHaveBeenCalled();
  });

  it("keeps the draft after a read or upload failure and allows another file selection", async () => {
    const getDocumentAsync = vi.fn(async () => ({ canceled: false, assets: [{ uri: "file:///example/sample.pdf", name: "sample.pdf", size: 3 }] }));
    const base64 = vi.fn(async () => "YWJj").mockRejectedValueOnce(new Error("native read error"));
    vi.stubGlobal("expo", { modules: {
      ExpoDocumentPicker: { getDocumentAsync },
      FileSystem: { FileSystemFile: class { base64 = base64; } },
    } });
    await mount(kind, "android");
    const input = () => root.root.findByType("TextInput" as never);
    await act(async () => input().props.onChangeText("review this"));
    await press("添加附件");
    await press("上传文件");
    expect(state.error).toHaveBeenCalledWith(expect.stringContaining("无法读取所选文件"));
    expect(state.upload).not.toHaveBeenCalled();
    state.upload.mockRejectedValueOnce(new Error("offline"));
    await press("添加附件");
    await press("上传文件");
    expect(state.error).toHaveBeenLastCalledWith(expect.stringContaining("上传文件失败"));
    expect(input().props.value).toBe("review this");
    expect(root.root.findAllByProps({ accessibilityLabel: "移除文件附件" })).toHaveLength(0);
    await press("添加附件");
    await press("上传文件");
    expect(button("移除文件附件").props.disabled).toBe(false);
    expect(state.send).not.toHaveBeenCalled();
  });

  it("only launches the selector once for two taps while the menu is closing", async () => {
    const getDocumentAsync = vi.fn(async () => ({ canceled: true, assets: null }));
    vi.stubGlobal("expo", { modules: { FileSystem: { FileSystemFile }, ExpoDocumentPicker: { getDocumentAsync } } });
    await mount(kind, "ios");
    await press("添加附件");
    const select = button("上传文件").props.onPress;
    await act(async () => {
      select();
      select();
      expect(getDocumentAsync).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(getDocumentAsync).toHaveBeenCalledTimes(1);
  });

  it("reports picker failure without exposing system paths and allows a retry", async () => {
    const getDocumentAsync = vi.fn(async () => ({ canceled: true, assets: null }))
      .mockRejectedValueOnce(new Error("Failed to load file:///example/sample.pdf"));
    vi.stubGlobal("expo", { modules: { FileSystem: { FileSystemFile }, ExpoDocumentPicker: { getDocumentAsync } } });
    await mount(kind, "ios");
    await press("添加附件");
    await press("上传文件");
    expect(state.error).toHaveBeenCalledWith(expect.stringContaining("文件选择器"));
    expect(state.error.mock.calls[0]![0]).not.toContain("file://");
    await press("添加附件");
    await press("上传文件");
    expect(getDocumentAsync).toHaveBeenCalledTimes(2);
    expect(state.error).toHaveBeenCalledTimes(1);
  });

  it("rejects oversized files before reading and leaves other selected files usable", async () => {
    const read = vi.fn(async () => Buffer.from("example").toString("base64"));
    vi.stubGlobal("expo", { modules: {
      FileSystem: { FileSystemFile: class { base64 = read; } },
      ExpoDocumentPicker: { getDocumentAsync: async () => ({ canceled: false, assets: [
        { name: "too-large.png", uri: "file:///example/too-large.png", size: 11 * 1024 * 1024 },
        { name: "notes.txt", uri: "file:///example/notes.txt", size: 7 },
      ] }) },
    } });
    await mount(kind, "android");
    await press("添加附件");
    await press("上传文件");
    expect(state.error).toHaveBeenCalledWith(expect.stringContaining("10 MB"));
    expect(read).toHaveBeenCalledTimes(1);
    expect(button("打开 notes.txt")).toBeDefined();
    await press("移除文件附件");
    expect(root.root.findAllByProps({ accessibilityLabel: "打开 notes.txt" })).toHaveLength(0);
    expect(state.upload).not.toHaveBeenCalled();
  });
});

it.each([["room", "ios"], ["private", "ios"], ["room", "android"], ["private", "android"]] as const)(
  "keeps the compact %s composer on the native height policy on %s",
  async (kind, platform) => {
    await mount(kind, platform);
    const input = () => root.root.findByType("TextInput" as never);
    expect(input().props.scrollEnabled).toBe(true);
    expect(typeof input().props.onLayout).toBe("function");
    const style = () => {
      const value = input().props.style as (Record<string, unknown> | null)[];
      return value.filter((entry): entry is Record<string, unknown> => !!entry);
    };
    expect(style()).toEqual(expect.arrayContaining([expect.objectContaining({ minHeight: 30, maxHeight: 160 })]));
    expect(style().some((entry) => Object.prototype.hasOwnProperty.call(entry, "height"))).toBe(false);

    await act(async () => input().props.onChangeText("a long draft that would grow on web"));
    expect(input().props.scrollEnabled).toBe(true);
    expect(style()).toEqual(expect.arrayContaining([expect.objectContaining({ minHeight: 30, maxHeight: 160 })]));
    expect(style().some((entry) => Object.prototype.hasOwnProperty.call(entry, "height"))).toBe(false);
  },
);
