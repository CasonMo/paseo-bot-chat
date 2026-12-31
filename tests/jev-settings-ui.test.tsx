import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JevRoutingSection } from "../client/panel/ChannelsSection";
import { DEFAULT_JEV_BASE_URL, DEFAULT_JEV_MODEL, type RoomRoutingMode } from "../shared/room-routing";

const state = vi.hoisted(() => ({
  configured: true,
  baseUrl: "http://127.0.0.1:3425/v1",
  model: "provider/model",
  mode: "jev" as RoomRoutingMode,
  debug: false,
  calls: [] as string[],
  requests: [] as { name: string; input: Record<string, unknown> }[],
  saveError: null as Error | null,
  removeError: null as Error | null,
  modeError: null as Error | null,
  debugError: null as Error | null,
  statusError: null as Error | null,
  statusGate: null as Promise<void> | null,
  toastShow: vi.fn(),
}));

const statusOf = () => ({
  configured: state.configured,
  baseUrl: state.baseUrl,
  model: state.model,
  mode: state.configured ? state.mode : "admin" as RoomRoutingMode,
  debug: state.debug,
});

vi.mock("react-native", () => ({ Pressable: "Pressable", Text: "Text", View: "View", Platform: { OS: "web" }, AppState: { addEventListener: () => ({ remove() {} }) }, NativeModules: {}, TurboModuleRegistry: { get: () => null } }));
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract: { name: string }) => async (input: unknown) => {
    state.calls.push(contract.name);
    const record = (input ?? {}) as Record<string, unknown>;
    state.requests.push({ name: contract.name, input: record });
    if (contract.name === "bots.jev.status") {
      if (state.statusGate) await state.statusGate;
      if (state.statusError) throw state.statusError;
      return statusOf();
    }
    if (contract.name === "bots.jev.save") {
      if (state.saveError) throw state.saveError;
      const wasConfigured = state.configured;
      state.configured = true;
      if (typeof record.baseUrl === "string" && record.baseUrl) state.baseUrl = record.baseUrl;
      if (typeof record.model === "string" && record.model) state.model = record.model;
      if (!wasConfigured) state.mode = "admin";
      return statusOf();
    }
    if (contract.name === "bots.jev.remove") {
      if (state.removeError) throw state.removeError;
      state.configured = false;
      state.mode = "admin";
      return statusOf();
    }
    if (contract.name === "bots.jev.mode") {
      if (state.modeError) throw state.modeError;
      if (record.mode === "jev" && !state.configured) throw new Error("Save a Jev API key before enabling Jev routing.");
      state.mode = record.mode === "jev" ? "jev" : "admin";
      return statusOf();
    }
    if (contract.name === "bots.jev.debug") {
      if (state.debugError) throw state.debugError;
      state.debug = record.enabled === true;
      return statusOf();
    }
    return statusOf();
  },
  defineTranslations: ({ resources }: { resources: unknown }) => ({ resources, message: () => "" }),
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
  SettingsSection: ({ children }: { children?: React.ReactNode }) => React.createElement("SettingsSection", null, children),
  SettingsCard: ({ children }: { children?: React.ReactNode }) => React.createElement("SettingsCard", null, children),
  SettingsRow: (props: Record<string, unknown>) => React.createElement("SettingsRow", props),
  SettingsInput: (props: Record<string, unknown>) => React.createElement("SettingsInput", props),
  SettingsAction: (props: Record<string, unknown>) => React.createElement("SettingsAction", props),
  SettingsSelect: (props: Record<string, unknown>) => React.createElement("SettingsSelect", props),
  SettingsSwitch: (props: Record<string, unknown>) => React.createElement("SettingsSwitch", props),
  useToast: () => ({ show: state.toastShow, error: vi.fn() }),
}));
vi.mock("../client/native", () => ({ confirmDialog: async () => true, errorText: (error: unknown) => error instanceof Error ? error.message : String(error) }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: ReactTestRenderer | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  state.configured = true;
  state.baseUrl = "http://127.0.0.1:3425/v1";
  state.model = "provider/model";
  state.mode = "jev";
  state.debug = false;
  state.calls = [];
  state.requests = [];
  state.saveError = null;
  state.removeError = null;
  state.modeError = null;
  state.debugError = null;
  state.statusError = null;
  state.statusGate = null;
  state.toastShow.mockReset();
});

const inputs = () => root!.root.findAllByType("SettingsInput" as never);
const inputByLabel = (label: string) => inputs().find((node) => node.props.label === label);
const actions = () => root!.root.findAllByType("SettingsAction" as never);
const actionByLabel = (label: string) => actions().find((node) => node.props.label === label);
const rows = () => root!.root.findAllByType("SettingsRow" as never);
const rowByLabel = (label: string) => rows().find((node) => node.props.label === label)!;
const select = () => root!.root.findAllByType("SettingsSelect" as never).find((node) => node.props.label === "Routing");
const debugSwitch = () => root!.root.findAllByType("SettingsSwitch" as never).find((node) => node.props.label === "Show Jev routing debug");
const lastRequest = (name: string) => state.requests.filter((entry) => entry.name === name).at(-1)!;

async function mount() {
  await act(async () => {
    root = create(<JevRoutingSection colors={{} as never} />);
    await Promise.resolve();
  });
}

describe("Jev routing settings section", () => {
  it("shows the global routing selector, loaded settings, actual destination and privacy summary", async () => {
    await mount();
    expect(rowByLabel("Status").props.hint).toBe("Configured");
    expect(select()!.props.value).toBe("jev");
    expect(select()!.props.disabled).toBe(false);
    expect(select()!.props.options).toEqual([
      { label: "AdminBot", value: "admin" },
      { label: "Jev", value: "jev" },
    ]);
    expect(select()!.props.hint).toContain("Applies to every group chat on this host");
    expect(inputByLabel("Jev base URL")!.props.initialValue).toBe("http://127.0.0.1:3425/v1");
    expect(inputByLabel("Jev model")!.props.initialValue).toBe("provider/model");
    expect(inputByLabel("Jev API key")!.props.initialValue).toBe("");
    expect(rowByLabel("Current destination").props.hint).toBe("http://127.0.0.1:3425/v1/systemone · provider/model");
    const dataToggle = root!.root.findAll((node) => node.props?.accessibilityLabel === "Data sent to Jev" && typeof node.props?.onPress === "function")[0]!;
    await act(async () => dataToggle.props.onPress());
    const data = root!.root.findAll((node) => (node.type as unknown) === "Text" && typeof node.props.children === "string" && node.props.children.includes("up to 6 recent user/assistant messages from this topic"))[0]!.props.children as string;
    expect(data).toContain("http://127.0.0.1:3425/v1/systemone");
    expect(data).toContain("provider/model");
    expect(data).toContain("up to 6 recent user/assistant messages from this topic");
    expect(data).toContain("identity details written in the message text or history may still be sent");
    expect(actionByLabel("Save Jev settings")!.props.hint).toContain("Saving a key does not enable Jev routing.");
    expect(actionByLabel("Save Jev settings")!.props.disabled).toBe(false);
    expect(actionByLabel("Remove Jev key")).toBeDefined();
  });

  it("hides the form and routing selector while loading or failed and retries without overwriting typed values", async () => {
    let release!: () => void;
    state.statusGate = new Promise<void>((resolve) => { release = resolve; });
    state.baseUrl = "http://127.0.0.1:3425/gateway";
    state.model = "provider/slow";
    await mount();
    expect(rowByLabel("Status").props.hint).toBe("Checking the Jev key…");
    expect(inputs()).toHaveLength(0);
    expect(select()).toBeUndefined();
    expect(actionByLabel("Save Jev settings")).toBeUndefined();
    expect(actionByLabel("Remove Jev key")).toBeUndefined();

    state.statusGate = null;
    await act(async () => { release(); await Promise.resolve(); });
    expect(inputByLabel("Jev base URL")!.props.initialValue).toBe("http://127.0.0.1:3425/gateway");
    expect(inputByLabel("Jev model")!.props.initialValue).toBe("provider/slow");
    expect(inputByLabel("Jev API key")!.props.initialValue).toBe("");
    expect(select()!.props.value).toBe("jev");

    await act(async () => { root!.unmount(); });
    root = undefined;
    state.statusError = new Error("raw sk-secret-value");
    state.calls = [];
    state.requests = [];
    await mount();
    expect(rowByLabel("Status").props.hint).toBe("Couldn't check the Jev key status.");
    expect(inputs()).toHaveLength(0);
    expect(select()).toBeUndefined();
    expect(actionByLabel("Save Jev settings")).toBeUndefined();
    expect(JSON.stringify(root!.toJSON())).not.toContain("sk-secret-value");
    const retry = actionByLabel("Jev key status")!;
    expect(retry).toBeDefined();

    state.statusError = null;
    state.statusGate = new Promise<void>((resolve) => { release = resolve; });
    await act(async () => { retry.props.onPress(); await Promise.resolve(); });
    expect(inputs()).toHaveLength(0);
    expect(select()).toBeUndefined();
    expect(state.calls.filter((name) => name === "bots.jev.status")).toHaveLength(2);
    state.statusGate = null;
    await act(async () => { release(); await Promise.resolve(); });
    expect(inputByLabel("Jev base URL")!.props.initialValue).toBe("http://127.0.0.1:3425/gateway");
    expect(inputByLabel("Jev model")!.props.initialValue).toBe("provider/slow");
    expect(select()!.props.value).toBe("jev");
  });

  it("keeps the key-only model save on the same destination and maps errors without echoing secrets", async () => {
    await mount();
    const statusCallsBefore = state.calls.filter((name) => name === "bots.jev.status").length;
    await act(async () => { inputByLabel("Jev model")!.props.onChangeText("provider/next"); });
    const save = () => actionByLabel("Save Jev settings")!;
    expect(save().props.disabled).toBe(false);
    await act(async () => { save().props.onPress(); await Promise.resolve(); });
    expect(lastRequest("bots.jev.save").input).toEqual({
      apiKey: "",
      baseUrl: "http://127.0.0.1:3425/v1",
      model: "provider/next",
    });
    expect(state.calls.filter((name) => name === "bots.jev.status")).toHaveLength(statusCallsBefore);
    expect(state.toastShow).toHaveBeenCalledWith("Jev settings saved.", { variant: "success" });
    expect(inputByLabel("Jev model")!.props.initialValue).toBe("provider/next");
    expect(select()!.props.value).toBe("jev");

    state.saveError = new Error("bad key sk-secret-value");
    await act(async () => { inputByLabel("Jev model")!.props.onChangeText("provider/bad"); });
    await act(async () => { save().props.onPress(); await Promise.resolve(); });
    expect(rowByLabel("Status").props.error).toBe("Couldn't save the Jev settings.");
    expect(JSON.stringify(root!.toJSON())).not.toContain("sk-secret-value");
    expect(state.calls.filter((name) => name === "bots.jev.status")).toHaveLength(statusCallsBefore);

    state.saveError = new Error("Enter the Jev API key again when changing the base URL.");
    await act(async () => { save().props.onPress(); await Promise.resolve(); });
    expect(rowByLabel("Status").props.error).toBe("Enter the Jev API key again when changing the base URL.");
  });

  it("requires a new key for a different base URL and allows equivalent normalized URLs with a blank key", async () => {
    await mount();
    await act(async () => { inputByLabel("Jev base URL")!.props.onChangeText("http://127.0.0.1:3425/v1/"); });
    expect(rowByLabel("Base URL changed")).toBeUndefined();
    expect(actionByLabel("Save Jev settings")!.props.disabled).toBe(false);

    await act(async () => { inputByLabel("Jev base URL")!.props.onChangeText("http://127.0.0.1:3426/v1"); });
    expect(rowByLabel("Base URL changed").props.hint).toBe("Enter the Jev API key again to save a different base URL.");
    expect(actionByLabel("Save Jev settings")!.props.disabled).toBe(true);

    await act(async () => { inputByLabel("Jev API key")!.props.onChangeText("ts_new_key_123"); });
    expect(actionByLabel("Save Jev settings")!.props.disabled).toBe(false);
    await act(async () => { actionByLabel("Save Jev settings")!.props.onPress(); await Promise.resolve(); });
    expect(lastRequest("bots.jev.save").input).toEqual({
      apiKey: "ts_new_key_123",
      baseUrl: "http://127.0.0.1:3426/v1",
      model: "provider/model",
    });
    expect(rowByLabel("Base URL changed")).toBeUndefined();
    expect(rowByLabel("Current destination").props.hint).toBe("http://127.0.0.1:3426/v1/systemone · provider/model");
  });

  it("clears pending input after removing the host key, returns to AdminBot and does not auto-enable on re-save", async () => {
    await mount();
    const statusCallsBefore = state.calls.filter((name) => name === "bots.jev.status").length;
    await act(async () => { inputByLabel("Jev API key")!.props.onChangeText("typed but not saved"); });
    const remove = actionByLabel("Remove Jev key")!;
    await act(async () => { await remove.props.onPress(); await Promise.resolve(); });
    expect(state.requests.filter((entry) => entry.name === "bots.jev.remove")).toHaveLength(1);
    expect(state.calls.filter((name) => name === "bots.jev.status")).toHaveLength(statusCallsBefore);
    expect(state.toastShow).toHaveBeenCalledWith("Jev key removed.", { variant: "success" });
    expect(rowByLabel("Status").props.hint).toBe("Not configured");
    expect(inputByLabel("Jev API key")!.props.initialValue).toBe("");
    expect(inputByLabel("Jev base URL")!.props.initialValue).toBe("http://127.0.0.1:3425/v1");
    expect(inputByLabel("Jev model")!.props.initialValue).toBe("provider/model");
    expect(select()!.props.value).toBe("admin");
    expect(select()!.props.disabled).toBe(true);
    expect(select()!.props.hint).toBe("Save a Jev API key below before enabling Jev routing.");
    expect(actionByLabel("Remove Jev key")).toBeUndefined();

    await act(async () => { inputByLabel("Jev API key")!.props.onChangeText("ts_test_key_123456"); });
    await act(async () => { actionByLabel("Save Jev settings")!.props.onPress(); await Promise.resolve(); });
    expect(select()!.props.value).toBe("admin");
    expect(select()!.props.disabled).toBe(false);
    expect(state.requests.filter((entry) => entry.name === "bots.jev.mode")).toHaveLength(0);
  });

  it("explicitly switches global routing, persists across reopen and rejects a switch without a key", async () => {
    state.mode = "admin";
    await mount();
    expect(select()!.props.value).toBe("admin");
    const statusCallsBefore = state.calls.filter((name) => name === "bots.jev.status").length;
    await act(async () => { select()!.props.onValueChange("jev"); await Promise.resolve(); });
    expect(lastRequest("bots.jev.mode").input).toEqual({ mode: "jev" });
    expect(select()!.props.value).toBe("jev");
    expect(state.toastShow).toHaveBeenCalledWith("Jev routing enabled.", { variant: "success" });
    expect(state.calls.filter((name) => name === "bots.jev.status")).toHaveLength(statusCallsBefore);

    await act(async () => { root!.unmount(); });
    root = undefined;
    state.calls = [];
    await mount();
    expect(select()!.props.value).toBe("jev");

    await act(async () => { select()!.props.onValueChange("admin"); await Promise.resolve(); });
    expect(lastRequest("bots.jev.mode").input).toEqual({ mode: "admin" });
    expect(select()!.props.value).toBe("admin");
    expect(state.toastShow).toHaveBeenCalledWith("AdminBot routing enabled.", { variant: "success" });
  });

  it("cannot select Jev without a saved key and maps a rejected mode change without echoing secrets", async () => {
    state.configured = false;
    state.mode = "admin";
    await mount();
    expect(select()!.props.value).toBe("admin");
    expect(select()!.props.disabled).toBe(true);
    expect(select()!.props.hint).toBe("Save a Jev API key below before enabling Jev routing.");
    await act(async () => { select()!.props.onValueChange("jev"); await Promise.resolve(); });
    expect(state.requests.filter((entry) => entry.name === "bots.jev.mode")).toHaveLength(0);
    expect(select()!.props.value).toBe("admin");

    state.configured = true;
    state.mode = "admin";
    state.modeError = new Error("raw sk-secret-value");
    await act(async () => { root!.unmount(); });
    root = undefined;
    await mount();
    await act(async () => { select()!.props.onValueChange("jev"); await Promise.resolve(); });
    expect(rowByLabel("Status").props.error).toBe("Couldn't update the routing mode.");
    expect(JSON.stringify(root!.toJSON())).not.toContain("sk-secret-value");
    expect(select()!.props.value).toBe("admin");

    state.modeError = new Error("Save a Jev API key before enabling Jev routing.");
    await act(async () => { select()!.props.onValueChange("jev"); await Promise.resolve(); });
    expect(rowByLabel("Status").props.error).toBe("Save a Jev API key before enabling Jev routing.");
    expect(select()!.props.value).toBe("admin");
  });

  it("clears an unsaved draft key when switching mode resets the endpoint fields", async () => {
    state.mode = "admin";
    await mount();
    await act(async () => {
      inputByLabel("Jev API key")!.props.onChangeText("draft_key_for_other_host");
      inputByLabel("Jev base URL")!.props.onChangeText("http://127.0.0.1:3426/v1");
      inputByLabel("Jev model")!.props.onChangeText("provider/other");
    });
    expect(actionByLabel("Save Jev settings")!.props.disabled).toBe(false);
    await act(async () => { select()!.props.onValueChange("jev"); await Promise.resolve(); });
    expect(inputByLabel("Jev base URL")!.props.initialValue).toBe("http://127.0.0.1:3425/v1");
    expect(inputByLabel("Jev model")!.props.initialValue).toBe("provider/model");
    expect(inputByLabel("Jev API key")!.props.initialValue).toBe("");
    expect(select()!.props.value).toBe("jev");
  });

  it("maps remove failures without echoing the raw error", async () => {
    state.removeError = new Error("raw sk-secret-value");
    await mount();
    await act(async () => { await actionByLabel("Remove Jev key")!.props.onPress(); await Promise.resolve(); });
    expect(rowByLabel("Status").props.error).toBe("Couldn't update the Jev settings.");
    expect(JSON.stringify(root!.toJSON())).not.toContain("sk-secret-value");
  });

  it("defaults to official values and refills saved values after saving and reopening", async () => {
    state.configured = false;
    state.mode = "admin";
    state.baseUrl = DEFAULT_JEV_BASE_URL;
    state.model = DEFAULT_JEV_MODEL;
    await mount();
    expect(select()!.props.value).toBe("admin");
    expect(select()!.props.disabled).toBe(true);
    expect(inputByLabel("Jev base URL")!.props.initialValue).toBe(DEFAULT_JEV_BASE_URL);
    expect(inputByLabel("Jev model")!.props.initialValue).toBe(DEFAULT_JEV_MODEL);
    expect(actionByLabel("Save Jev settings")!.props.disabled).toBe(true);

    await act(async () => {
      inputByLabel("Jev API key")!.props.onChangeText("ts_first_key_123");
      inputByLabel("Jev base URL")!.props.onChangeText("http://127.0.0.1:3425/gateway");
      inputByLabel("Jev model")!.props.onChangeText("provider/saved");
    });
    expect(actionByLabel("Save Jev settings")!.props.disabled).toBe(false);
    await act(async () => { actionByLabel("Save Jev settings")!.props.onPress(); await Promise.resolve(); });
    expect(inputByLabel("Jev base URL")!.props.initialValue).toBe("http://127.0.0.1:3425/gateway");
    expect(inputByLabel("Jev model")!.props.initialValue).toBe("provider/saved");
    expect(inputByLabel("Jev API key")!.props.initialValue).toBe("");
    expect(select()!.props.value).toBe("admin");
    expect(select()!.props.disabled).toBe(false);

    await act(async () => { root!.unmount(); });
    root = undefined;
    state.calls = [];
    await mount();
    expect(select()!.props.value).toBe("admin");
    expect(inputByLabel("Jev base URL")!.props.initialValue).toBe("http://127.0.0.1:3425/gateway");
    expect(inputByLabel("Jev model")!.props.initialValue).toBe("provider/saved");
    expect(rowByLabel("Current destination").props.hint).toBe("http://127.0.0.1:3425/gateway/systemone · provider/saved");
  });

  it("toggles Jev debug independently without resetting drafts or mode and maps failures", async () => {
    state.mode = "admin";
    state.debug = false;
    await mount();
    expect(debugSwitch()!.props.value).toBe(false);
    expect(debugSwitch()!.props.hint).toContain("rooms and external chats");
    expect(debugSwitch()!.props.hint).toContain("cannot be recalled");
    await act(async () => {
      inputByLabel("Jev base URL")!.props.onChangeText("http://127.0.0.1:3426/v1");
      inputByLabel("Jev model")!.props.onChangeText("provider/edited");
      inputByLabel("Jev API key")!.props.onChangeText("draft_key_for_toggle");
    });
    await act(async () => { debugSwitch()!.props.onValueChange(true); await Promise.resolve(); });
    expect(lastRequest("bots.jev.debug").input).toEqual({ enabled: true });
    expect(debugSwitch()!.props.value).toBe(true);
    expect(select()!.props.value).toBe("admin");
    expect(inputByLabel("Jev base URL")!.props.initialValue).toBe("http://127.0.0.1:3426/v1");
    expect(inputByLabel("Jev model")!.props.initialValue).toBe("provider/edited");
    expect(inputByLabel("Jev API key")!.props.initialValue).toBe("draft_key_for_toggle");
    expect(state.requests.filter((entry) => entry.name === "bots.jev.save" || entry.name === "bots.jev.mode")).toHaveLength(0);

    state.debugError = new Error("raw secret_value_123");
    await act(async () => { debugSwitch()!.props.onValueChange(false); await Promise.resolve(); });
    expect(debugSwitch()!.props.value).toBe(true);
    expect(rowByLabel("Status").props.error).toBe("Couldn't update the Jev debug setting.");
    expect(JSON.stringify(root!.toJSON())).not.toContain("secret_value_123");
  });

  it("keeps debug state across saves and mode switches and hides the switch while loading", async () => {
    state.debug = true;
    state.mode = "admin";
    await mount();
    expect(debugSwitch()!.props.value).toBe(true);
    await act(async () => { select()!.props.onValueChange("jev"); await Promise.resolve(); });
    expect(debugSwitch()!.props.value).toBe(true);
    await act(async () => { inputByLabel("Jev model")!.props.onChangeText("provider/next"); });
    await act(async () => { actionByLabel("Save Jev settings")!.props.onPress(); await Promise.resolve(); });
    expect(debugSwitch()!.props.value).toBe(true);

    await act(async () => { root!.unmount(); });
    root = undefined;
    let release!: () => void;
    state.statusGate = new Promise<void>((resolve) => { release = resolve; });
    const loadingMount = act(async () => {
      root = create(<JevRoutingSection colors={{} as never} />);
      await Promise.resolve();
    });
    await loadingMount;
    expect(debugSwitch()).toBeUndefined();
    state.statusGate = null;
    await act(async () => { release(); await Promise.resolve(); });
    expect(debugSwitch()!.props.value).toBe(true);
  });
});
