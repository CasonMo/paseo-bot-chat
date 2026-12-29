import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { BotsSurface } from "../client/BotsSurface";
import { BotSidebar } from "../client/BotSidebar";
import { SettingsView } from "../client/SettingsView";
import { botSettings, DEFAULT_BOT_LIST_UI } from "../shared/bot";

const host = vi.hoisted(() => ({
  ready: false,
  platform: "web",
  window: { width: 390, height: 844 },
  api: {
    agents: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false }, subscription: { release: async () => {} } }),
      subscribe: () => () => {},
    },
    providers: { snapshot: async () => ({ entries: [] }) },
  },
  rpc: async () => ({}),
  toast: { error: vi.fn() },
}));

vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => host.api,
  useHosts: () => [],
  useRpc: () => host.rpc,
  useSubscription: () => ({ status: "live" }),
  useSettings: (definition: typeof botSettings) => host.ready
    ? { status: "ready", values: definition.schema.parse({}), revision: "test", save: async () => true }
    : { status: "loading" },
  defineTranslations: (definition: { resources: unknown }) => ({ ...definition, message: (key: string) => key }),
  useTranslation: () => ({ locale: "en" }),
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon", ScrollView: "ScrollView", FlatList: "FlatList", TextInput: "TextInput",
  SettingsRow: "SettingsRow", SettingsCard: "SettingsCard", SettingsAction: "SettingsAction",
  SettingsSection: "SettingsSection", SettingsSelect: "SettingsSelect", SettingsSwitch: "SettingsSwitch", SettingsInput: "SettingsInput",
  Modal: Object.assign(() => null, { Content: "ModalContent" }),
  useToast: () => host.toast,
}));
vi.mock("react-native", async () => {
  const { createElement } = await import("react");
  return {
    View: "View", Text: "Text", Image: "Image", ActivityIndicator: "ActivityIndicator",
    Pressable: ({ children, ...props }: { children: ReactNode | ((state: { pressed: boolean }) => ReactNode) }) => createElement("Pressable", props, typeof children === "function" ? children({ pressed: false }) : children),
    Platform: { get OS() { return host.platform; }, select: (options: Record<string, unknown>) => options[host.platform] ?? options.default },
    Dimensions: { get: () => host.window },
    Keyboard: { addListener: () => ({ remove() {} }) },
    TurboModuleRegistry: { get: () => null }, NativeModules: {},
    AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
    Animated: {
      Value: class { interpolate() { return {}; } },
      View: "AnimatedView",
      loop: () => ({ start() {}, stop() {} }),
      timing: () => ({}), sequence: () => ({}),
    },
    Easing: { linear() {} },
  };
});

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReactTestRenderer | undefined;
let queryClient: QueryClient | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  queryClient?.clear();
  host.ready = false;
  host.platform = "web";
  host.window = { width: 390, height: 844 };
});

describe("native Bot Chat screen insets", () => {
  async function mount(platform: "ios" | "android") {
    host.ready = true;
    host.platform = platform;
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let reserved = 0;
    const frame = {
      measureInWindow(callback: (x: number, y: number, width: number, height: number) => void) {
        callback(0, 111, host.window.width, host.window.height - 111 - reserved);
      },
    };
    await act(async () => {
      root = create(
        <QueryClientProvider client={queryClient!}>
          <BotsSurface
            theme={{ colors: { surface0: "#282c34", surface1: "#333333", surface2: "#444444", foreground: "#ffffff", foregroundMuted: "#eeeeee", accent: "#00ff88", border: "#666666" } } as never}
            host={{ id: "local", label: "Test host" }} layout={{ compact: true, platform }} params={{}} openScreen={vi.fn()}
          />
        </QueryClientProvider>,
        { createNodeMock: () => frame },
      );
    });
    return async (width: number, height: number, hostPadding: number) => {
      host.window = { width, height };
      reserved = hostPadding;
      const view = root!.root.findAll((node) => typeof node.props.onLayout === "function")[0]!;
      await act(async () => view.props.onLayout({ nativeEvent: { layout: host.window } }));
      const list = root!.root.findByType(BotSidebar);
      let edge = height - reserved;
      for (let parent = list.parent; parent; parent = parent.parent) {
        const style = parent.props.style;
        if (style?.position === "absolute") edge -= style.bottom ?? 0;
      }
      return { background: edge, footer: edge - list.props.bottomInset };
    };
  }

  it("paints through the host inset and keeps a single safe area after rotation", async () => {
    const layout = await mount("ios");
    expect(await layout(390, 844, 34)).toEqual({ background: 844, footer: 810 });
    expect(await layout(844, 390, 21)).toEqual({ background: 390, footer: 369 });
    // Older hosts give the plugin the full window.
    expect(await layout(844, 390, 0)).toEqual({ background: 390, footer: 369 });
  });

  it("uses current host measurements when startup insets are missing and rejects keyboard-sized gaps", async () => {
    const layout = await mount("android");
    expect(await layout(412, 915, 24)).toEqual({ background: 915, footer: 891 });
    expect(await layout(412, 915, 300)).toEqual({ background: 615, footer: 615 });
  });
});

describe("bot surface settings loading", () => {
  it.each([false, true])("renders after settings load and reload with compact=%s", async (compact) => {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const screen = () => (
      <QueryClientProvider client={queryClient!}>
        <BotsSurface
          theme={{ colors: { surface0: "#ffffff", surface1: "#eeeeee", surface2: "#dddddd", foreground: "#111111", foregroundMuted: "#666666", accent: "#0000ff", border: "#cccccc" } } as never}
          host={{ id: "local", label: "Test host" } as never}
          layout={{ compact, platform: "web" } as never}
          navigation={{} as never}
          params={{}}
        />
      </QueryClientProvider>
    );
    await act(async () => { root = create(screen()); });
    expect(root!.root.findAllByProps({ accessibilityLabel: "Loading bots" })).toHaveLength(1);

    host.ready = true;
    await act(async () => { root!.update(screen()); });
    expect(root!.root.findAllByProps({ accessibilityLabel: "Loading bots" })).toHaveLength(0);
    expect(root!.root.findAll((node) => node.props.accessibilityLabel === "Skills & Tools").length).toBeGreaterThan(0);

    host.ready = false;
    await act(async () => { root!.update(screen()); });
    expect(root!.root.findAllByProps({ accessibilityLabel: "Loading bots" })).toHaveLength(1);
    host.ready = true;
    await act(async () => { root!.update(screen()); });
    expect(root!.root.findAll((node) => node.props.accessibilityLabel === "Skills & Tools").length).toBeGreaterThan(0);
  });
});

describe("relay chain depth settings", () => {
  it("shows the default and saves only explicit valid or unlimited limits", async () => {
    const save = vi.fn(async () => true);
    const screen = (relayMaxDepth?: number) => (
      <SettingsView
        colors={{ surface0: "#ffffff", surface1: "#eeeeee", surface2: "#dddddd", foreground: "#111111", foregroundMuted: "#666666", accent: "#0000ff", border: "#cccccc" } as never}
        ui={DEFAULT_BOT_LIST_UI}
        relayMaxDepth={relayMaxDepth}
        bottomInset={0}
        onChange={vi.fn()}
        onSaveRelayMaxDepth={save}
        onBack={vi.fn()}
      />
    );
    await act(async () => { root = create(screen()); });
    const section = () => root!.root.findByProps({ title: "Group chats" });
    const field = () => section().findByType("SettingsInput" as never);
    const action = () => section().findByType("SettingsAction" as never);
    expect(field().props.initialValue).toBe("6");
    expect(action().props.disabled).toBe(true);

    for (const invalid of ["", "-1", "1.5", "1e2", "9007199254740992"]) {
      await act(async () => { field().props.onChangeText(invalid); });
      expect(action().props.disabled).toBe(true);
      await act(async () => { action().props.onPress(); });
    }
    expect(save).not.toHaveBeenCalled();

    for (const limit of [12, 0]) {
      await act(async () => { field().props.onChangeText(String(limit)); });
      expect(action().props.disabled).toBe(false);
      await act(async () => { action().props.onPress(); });
      expect(save).toHaveBeenLastCalledWith(limit);
      await act(async () => { root!.update(screen(limit)); });
      expect(field().props.initialValue).toBe(String(limit));
      expect(action().props.disabled).toBe(true);
    }
    expect(action().props.label).toBe("No relay depth limit");
  });
});
