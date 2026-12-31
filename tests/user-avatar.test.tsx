import { readFileSync } from "node:fs";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UserAvatar, UserAvatarProvider } from "../client/UserAvatar";
import { SettingsView } from "../client/SettingsView";
import { botSettings, BotListUiSchema, DEFAULT_BOT_LIST_UI } from "../shared/bot";

vi.mock("react-native", () => ({ Image: "Image", Text: "Text", View: "View", Pressable: "Pressable", Platform: { OS: "web" } }));
vi.mock("@getpaseo/plugin/client", () => ({ useRpc: () => async () => ({ configured: false }) }));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  ScrollView: "ScrollView", Icon: "Icon", SettingsAction: "SettingsAction", SettingsCard: "SettingsCard", SettingsRow: "SettingsRow", SettingsSection: "SettingsSection", SettingsSelect: "SettingsSelect", SettingsSwitch: "SettingsSwitch", SettingsInput: "SettingsInput", useToast: () => ({ show: vi.fn(), error: vi.fn() }),
}));
vi.mock("../client/ChannelsScreen", () => ({ ChannelsScreen: "ChannelsScreen" }));
vi.mock("../client/i18n", () => ({ t: (value: string) => value }));
vi.mock("../client/native", () => ({ withAlpha: () => "#eee", confirmDialog: async () => false, errorText: (error: unknown) => String(error) }));
vi.mock("../client/library/parts", () => ({ BackBar: "BackBar", PageTitle: "PageTitle", PAGE_STYLE: { paddingBottom: 0 } }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReactTestRenderer | undefined;
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; });

describe("user avatar", () => {
  it("defaults older settings to portrait 1 and validates all choices", () => {
    expect(BotListUiSchema.parse({}).userAvatar).toBe("1");
    for (const userAvatar of ["1", "2", "3"]) {
      const settings = botSettings.schema.parse({ ui: { userAvatar } });
      expect(botSettings.schema.parse(JSON.parse(JSON.stringify(settings))).ui?.userAvatar).toBe(userAvatar);
    }
    expect(BotListUiSchema.safeParse({ userAvatar: "4" }).success).toBe(false);
  });

  it("uses the selected offline portrait and updates mounted messages", async () => {
    await act(async () => { root = create(<UserAvatar size={28} />); });
    const picture = () => root!.root.findByType("Image" as never);
    const uris: string[] = [picture().props.source.uri];
    for (const value of ["2", "3", "1"] as const) {
      await act(async () => { root!.update(<UserAvatarProvider value={value}><UserAvatar size={28} /></UserAvatarProvider>); });
      expect(picture().props.resizeMode).toBe("contain");
      expect(picture().props.style).toEqual({ width: 28, height: 28 });
      const uri: string = picture().props.source.uri;
      const expected = readFileSync(new URL("../assets/avatars/user-" + value + ".png", import.meta.url));
      expect(Buffer.from(uri.split(",")[1]!, "base64")).toEqual(expected);
      expect(expected.readUInt32BE(16)).toBe(192);
      expect(expected.includes(Buffer.from("tRNS"))).toBe(true);
      uris.push(uri);
    }
    expect(new Set(uris).size).toBe(3);
    expect(uris[0]).toBe(uris[3]);
  });

  it("offers a persistent selection in global settings", async () => {
    const onChange = vi.fn();
    await act(async () => { root = create(<SettingsView colors={{} as never} ui={DEFAULT_BOT_LIST_UI} bottomInset={0} onChange={onChange} onSaveRelayLimits={async () => true} onBack={() => {}} />); });
    const choices = root!.root.findAll((node) => node.props.accessibilityRole === "button" && String(node.props.accessibilityLabel).startsWith("Portrait "));
    expect(choices.map((node) => node.props.accessibilityLabel)).toEqual(["Portrait 1", "Portrait 2", "Portrait 3"]);
    expect(choices.map((node) => node.props.accessibilityState.selected)).toEqual([true, false, false]);
    expect(choices.map((node) => node.props["aria-pressed"])).toEqual([true, false, false]);
    await act(async () => { choices[1]!.props.onFocus(); });
    expect(choices[1]!.props.style.outlineStyle).toBe("solid");
    expect(root!.root.findAllByType("Image" as never)).toHaveLength(3);
    await act(async () => { choices[1]!.props.onPress(); });
    expect(onChange).toHaveBeenCalledWith({ userAvatar: "2" });
  });
});
