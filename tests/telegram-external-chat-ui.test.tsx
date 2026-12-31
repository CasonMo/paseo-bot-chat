import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppI18n } from "../client/i18n";
import { ChannelsSection } from "../client/panel/ChannelsSection";
import { SettingsView } from "../client/SettingsView";
import { DEFAULT_BOT_LIST_UI } from "../shared/bot";
import {
  channelRemoveRpc,
  channelSaveRpc,
  channelStatusRpc,
  channelTestRpc,
  type ChannelStatus,
} from "../shared/channels";

const state = vi.hoisted(() => ({
  locale: "en",
  statusRpc: vi.fn(),
  saveRpc: vi.fn(),
  removeRpc: vi.fn(),
  testRpc: vi.fn(),
  toastShow: vi.fn(),
  confirmDialog: vi.fn(),
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (rpc: { name: string }) => {
    if (rpc.name === channelStatusRpc.name) return state.statusRpc;
    if (rpc.name === channelSaveRpc.name) return state.saveRpc;
    if (rpc.name === channelRemoveRpc.name) return state.removeRpc;
    if (rpc.name === channelTestRpc.name) return state.testRpc;
    return vi.fn();
  },
  defineTranslations: ({ resources }: { resources: unknown }) => ({ resources, message: () => "" }),
  useTranslation: () => ({ locale: state.locale, t: () => "" }),
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  ScrollView: "ScrollView",
  Icon: "Icon",
  SettingsAction: "SettingsAction",
  SettingsCard: "SettingsCard",
  SettingsInput: "SettingsInput",
  SettingsRow: "SettingsRow",
  SettingsSection: "SettingsSection",
  SettingsSelect: "SettingsSelect",
  SettingsSwitch: "SettingsSwitch",
  useToast: () => ({ show: state.toastShow }),
}));

vi.mock("react-native", () => ({
  Platform: { OS: "web" },
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
}));

vi.mock("../client/native", () => ({
  confirmDialog: state.confirmDialog,
  errorText: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  withAlpha: () => "#eee",
}));

vi.mock("../client/library/parts", () => ({
  BackBar: "BackBar",
  PAGE_STYLE: { paddingBottom: 0 },
  PageTitle: "PageTitle",
}));

vi.mock("../client/UserAvatar", () => ({
  UserAvatar: "UserAvatar",
  UserAvatarProvider: "UserAvatarProvider",
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const EMPTY_PLATFORM = { configured: false, state: "off" as const, account: null, error: null };

function bindingStatus(telegram: ChannelStatus["telegram"]): { bindings: ChannelStatus[] } {
  return {
    bindings: [
      {
        targetKind: "global",
        targetId: "global",
        wecom: EMPTY_PLATFORM,
        feishu: EMPTY_PLATFORM,
        telegram,
      },
    ],
  };
}

let root: ReactTestRenderer | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  state.locale = "en";
  state.statusRpc.mockResolvedValue({ bindings: [] });
  state.saveRpc.mockResolvedValue(bindingStatus({ configured: true, state: "connected", account: "@demo_bot", error: null }).bindings[0]);
  state.removeRpc.mockResolvedValue(bindingStatus(EMPTY_PLATFORM).bindings[0]);
  state.testRpc.mockResolvedValue(bindingStatus({ configured: true, state: "connected", account: "@demo_bot", error: null }).bindings[0]);
  state.confirmDialog.mockResolvedValue(true);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
});

async function renderSection() {
  await act(async () => {
    root = create(
      <AppI18n>
        <ChannelsSection colors={{} as never} targetKind="global" targetId="global" />
      </AppI18n>,
    );
  });
}

function telegramSection() {
  return root!.root.findByProps({ title: "Telegram" });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("Telegram ChannelsSection UI", () => {
  it("requires confirmation for access changes and never auto-saves the device language", async () => {
    state.locale = "pt-BR";
    state.statusRpc.mockResolvedValue(bindingStatus({ configured: true, state: "connected", account: null, error: null }));
    await renderSection();
    expect(state.saveRpc).not.toHaveBeenCalled();
    const access = telegramSection().findByProps({ label: "Allowed senders" });
    await act(async () => access.props.onChangeText("11, -42:12"));
    state.confirmDialog.mockResolvedValueOnce(false);
    const press = () => telegramSection().findByProps({ label: "Telegram connection" }).props.onPress();
    await act(async () => { press(); });
    expect(state.saveRpc).not.toHaveBeenCalled();
    await act(async () => { press(); });
    expect(state.saveRpc).toHaveBeenCalledWith(expect.objectContaining({ telegram: { access: ["11", "-42:12"], token: undefined } }));
    await act(async () => { root!.root.findByProps({ label: "External message language" }).props.onValueChange("pt"); });
    expect(state.saveRpc).toHaveBeenCalledWith({ targetKind: "global", targetId: "global", locale: "pt" });
  });

  it("C34 ChannelsSection renders Telegram secret field Not configured and BotFather hint", async () => {
    await renderSection();
    const section = telegramSection();
    expect(section.props.info).toContain("@BotFather");
    const input = section.findByProps({ label: "Bot token" });
    expect(input.props.secureTextEntry).toBe(true);
    const statusRow = section.findByProps({ label: "Status" });
    expect(statusRow.props.hint).toBe("Not configured");
  });

  it("C35 Telegram Save disabled while empty and saves token", async () => {
    await renderSection();
    const saveAction = () => telegramSection().findByProps({ label: "Telegram connection" });
    expect(saveAction().props.disabled).toBe(true);

    const input = telegramSection().findByProps({ label: "Bot token" });
    await act(async () => {
      input.props.onChangeText("123456:ABC_secretToken");
    });
    expect(saveAction().props.disabled).toBe(false);

    await act(async () => {
      saveAction().props.onPress();
    });
    expect(state.saveRpc).toHaveBeenCalledWith({
      targetKind: "global",
      targetId: "global",
      telegram: { token: "123456:ABC_secretToken" },
    });
  });

  it("C36 Telegram save success clears field shows toast placeholder and status", async () => {
    state.statusRpc
      .mockResolvedValueOnce({ bindings: [] })
      .mockResolvedValueOnce(bindingStatus({ configured: true, state: "connected", account: "@paseo_bot", error: null }));

    await renderSection();
    await act(async () => {
      telegramSection().findByProps({ label: "Bot token" }).props.onChangeText("123456:ABC_secretToken");
    });
    await act(async () => {
      telegramSection().findByProps({ label: "Telegram connection" }).props.onPress();
    });

    expect(state.toastShow).toHaveBeenCalledWith("Telegram connection saved.", { variant: "success" });
    const input = telegramSection().findByProps({ label: "Bot token" });
    expect(input.props.initialValue).toBe("");
    expect(input.props.placeholder).toBe("Saved; leave blank to keep");
    const statusRow = telegramSection().findByProps({ label: "Status" });
    expect(statusRow.props.hint).toBe("Connected as @paseo_bot");
    expect(JSON.stringify(statusRow.props)).not.toContain("123456:ABC_secretToken");

    // Connecting and Connection failed branches
    state.statusRpc.mockResolvedValueOnce(bindingStatus({ configured: true, state: "connecting", account: "@paseo_bot", error: null }));
    await act(async () => {
      telegramSection().findByProps({ label: "Test connection" }).props.onPress();
    });
    expect(telegramSection().findByProps({ label: "Status" }).props.hint).toBe("Connecting…");

    state.statusRpc.mockResolvedValueOnce(bindingStatus({ configured: true, state: "error", account: null, error: "Unauthorized" }));
    await act(async () => {
      telegramSection().findByProps({ label: "Test connection" }).props.onPress();
    });
    expect(telegramSection().findByProps({ label: "Status" }).props.hint).toBe("Connection failed");
    expect(telegramSection().findByProps({ label: "Status" }).props.error).toBe("Unauthorized");
  });

  it("C37 blank Telegram resend sends undefined token and keeps saved token", async () => {
    state.statusRpc.mockResolvedValue(bindingStatus({ configured: true, state: "connected", account: "@saved_bot", error: null }));
    await renderSection();

    const saveAction = telegramSection().findByProps({ label: "Telegram connection" });
    expect(saveAction.props.disabled).toBe(false);
    await act(async () => {
      saveAction.props.onPress();
    });

    expect(state.saveRpc).toHaveBeenCalledWith({
      targetKind: "global",
      targetId: "global",
      telegram: { token: undefined },
    });
  });

  it("C38 Telegram Test connection calls test and updates status", async () => {
    state.statusRpc
      .mockResolvedValueOnce(bindingStatus({ configured: true, state: "connecting", account: "@test_bot", error: null }))
      .mockResolvedValueOnce(bindingStatus({ configured: true, state: "error", account: "@test_bot", error: "Telegram getMe failed (401)" }));
    await renderSection();

    await act(async () => {
      telegramSection().findByProps({ label: "Test connection" }).props.onPress();
    });

    expect(state.testRpc).toHaveBeenCalledWith({ targetKind: "global", targetId: "global", platform: "telegram" });
    expect(telegramSection().findByProps({ label: "Status" }).props.hint).toBe("Connection failed");
    expect(telegramSection().findByProps({ label: "Status" }).props.error).toBe("Telegram getMe failed (401)");
  });

  it("C39 Remove Telegram confirms destructive dialog then removes and resets", async () => {
    state.statusRpc
      .mockResolvedValueOnce(bindingStatus({ configured: true, state: "connected", account: "@rm_bot", error: null }))
      .mockResolvedValueOnce(bindingStatus(EMPTY_PLATFORM));
    state.confirmDialog.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    await renderSection();
    await act(async () => {
      telegramSection().findByProps({ label: "Remove Telegram" }).props.onPress();
    });
    expect(state.confirmDialog).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Remove Telegram?",
        message: "Stops this connection and deletes its saved secret.",
        destructive: true,
      }),
    );
    expect(state.removeRpc).not.toHaveBeenCalled();

    await act(async () => {
      telegramSection().findByProps({ label: "Remove Telegram" }).props.onPress();
    });
    expect(state.removeRpc).toHaveBeenCalledWith({ targetKind: "global", targetId: "global", platform: "telegram" });
    expect(telegramSection().findByProps({ label: "Status" }).props.hint).toBe("Not configured");
    expect(telegramSection().findByProps({ label: "Bot token" }).props.initialValue).toBe("");
    expect(telegramSection().findByProps({ label: "Telegram connection" }).props.disabled).toBe(true);
  });

  it("C40 Telegram RPC failure shows token-free error and busy disables controls", async () => {
    const token = "123456789:AAH_SecretNeverEcho";
    state.statusRpc.mockRejectedValueOnce(new Error(`status failed ${token}`));
    await renderSection();
    let errorRow = root!.root.findByProps({ label: "Couldn't update the connection" });
    expect(errorRow.props.error).not.toContain(token);
    expect(errorRow.props.error).toContain("[redacted]");

    state.statusRpc.mockResolvedValue(bindingStatus({ configured: true, state: "connected", account: "@busy_bot", error: null }));
    const pendingSave = deferred<unknown>();
    state.saveRpc.mockReturnValueOnce(pendingSave.promise);
    await renderSection();

    await act(async () => {
      telegramSection().findByProps({ label: "Telegram connection" }).props.onPress();
    });
    expect(telegramSection().findByProps({ label: "Telegram connection" }).props.disabled).toBe(true);
    expect(telegramSection().findByProps({ label: "Test connection" }).props.disabled).toBe(true);
    expect(telegramSection().findByProps({ label: "Remove Telegram" }).props.disabled).toBe(true);

    await act(async () => {
      pendingSave.reject(new Error(`save failed ${token}`));
    });
    errorRow = root!.root.findByProps({ label: "Couldn't update the connection" });
    expect(errorRow.props.error).not.toContain(token);

    state.testRpc.mockRejectedValueOnce(new Error(`test failed ${token}`));
    await act(async () => {
      telegramSection().findByProps({ label: "Test connection" }).props.onPress();
    });
    expect(root!.root.findByProps({ label: "Couldn't update the connection" }).props.error).not.toContain(token);

    state.removeRpc.mockRejectedValueOnce(new Error(`remove failed ${token}`));
    await act(async () => {
      telegramSection().findByProps({ label: "Remove Telegram" }).props.onPress();
    });
    expect(root!.root.findByProps({ label: "Couldn't update the connection" }).props.error).not.toContain(token);
  });

  it("C41 Telegram UI strings have zh translations and copy names three platforms", async () => {
    state.locale = "zh-CN";
    await renderSection();
    const tg = telegramSection();
    expect(tg.props.info).toContain("@BotFather");
    expect(tg.props.info).not.toContain("Create a bot with");
    expect(tg.findByProps({ label: "Telegram 连接" }).props.hint).toContain("长轮询");
    expect(root!.root.findByProps({ title: "话题" }).props.info).toContain("企微、飞书或 Telegram");

    state.locale = "en";
    await act(async () => {
      root!.unmount();
      root = create(
        <AppI18n>
          <SettingsView colors={{ surface0: "#fff", accent: "#00f" } as never} ui={DEFAULT_BOT_LIST_UI} bottomInset={0} onChange={vi.fn()} onSaveRelayLimits={async () => true} onBack={vi.fn()} />
        </AppI18n>,
      );
    });
    const externalSectionEn = root!.root.findByProps({ title: "External chat" });
    expect(externalSectionEn.props.info).toContain("WeCom");
    expect(externalSectionEn.props.info).toContain("Feishu");
    expect(externalSectionEn.props.info).toContain("Telegram");

    state.locale = "zh-CN";
    await act(async () => {
      root!.update(
        <AppI18n>
          <SettingsView colors={{ surface0: "#fff", accent: "#00f" } as never} ui={DEFAULT_BOT_LIST_UI} bottomInset={0} onChange={vi.fn()} onSaveRelayLimits={async () => true} onBack={vi.fn()} />
        </AppI18n>,
      );
    });
    const externalSectionZh = root!.root.findByProps({ title: "外部聊天" });
    expect(externalSectionZh.props.info).toContain("企业微信");
    expect(externalSectionZh.props.info).toContain("飞书");
    expect(externalSectionZh.props.info).toContain("Telegram");
  });
});
