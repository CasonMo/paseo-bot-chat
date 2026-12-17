import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { BotPanel } from "../client/panel/BotPanel";
import { makeBot } from "./helpers";

vi.mock("react-native", () => ({ View: "View", Text: "Text", Pressable: "Pressable", Platform: { OS: "web", select: (items: Record<string, unknown>) => items.web ?? items.default } }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: "Icon", ScrollView: "ScrollView", Modal: Object.assign(() => null, { Content: "ModalContent" }) }));
vi.mock("../client/Avatar", () => ({ Avatar: "Avatar" }));
vi.mock("../client/data", () => ({ useBotHost: () => ({ api: null, online: true }) }));
vi.mock("../client/native", () => ({ nativeTokens: () => ({ dark: false, foregroundExtraMuted: "#777" }), useHover: () => ({ hovered: false, hoverProps: {} }), withAlpha: () => "#eee" }));
vi.mock("../client/panel/controls", () => ({ Alert: "Alert", Button: "Button", SearchField: "SearchField", useCompact: () => false }));
vi.mock("../client/typography", () => ({ ui: (size: number) => size }));
vi.mock("../client/i18n", () => ({ t: (value: string) => value }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReactTestRenderer | undefined;
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; });

it("lists each bot settings section once while retaining search and actions", async () => {
  const bot = makeBot({ id: "bot-test", name: "Assistant" });
  const onSection = vi.fn();
  const props = { colors: {}, bot, localHost: { id: "local", label: "Host" }, section: null, onSection, onClose: () => {}, bottomInset: 0 } as unknown as Parameters<typeof BotPanel>[0];
  await act(async () => { root = create(<BotPanel {...props} />); });
  for (const label of ["Identity", "Soul", "Model", "Permissions", "Skills", "Memory", "Routines"]) {
    expect(root!.root.findAll((node) => node.props.accessibilityRole === "button" && node.props.accessibilityLabel === label)).toHaveLength(1);
  }
  const identity = root!.root.find((node) => node.props.accessibilityLabel === "Identity");
  await act(async () => { identity.props.onPress(); });
  expect(onSection).toHaveBeenCalledWith("identity");
});
