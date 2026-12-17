import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { BotsSurface } from "../client/BotsSurface";
import { botSettings } from "../shared/bot";

const host = vi.hoisted(() => ({
  ready: false,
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
    Platform: { OS: "web", select: (options: Record<string, unknown>) => options.web ?? options.default },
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
