import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RecommendationsSection } from "../client/panel/ChannelsSection";
import { normalizeRecommendationBaseUrl } from "../shared/recommendations";

const KEY = "sk-recommendation-ui-secret";

const state = vi.hoisted(() => ({
  enabled: true,
  source: "admin" as "admin" | "custom",
  confirmedBaseUrl: null as string | null,
  follow: { baseUrl: "http://127.0.0.1:3425/v1" as string | null, model: "claude-sonnet-4" as string | null, available: true, reason: null as string | null },
  custom: { configured: false, baseUrl: null as string | null, model: null as string | null },
  active: { baseUrl: "http://127.0.0.1:3425/v1" as string | null, model: "claude-sonnet-4" as string | null, ready: false, reason: "not-confirmed" as string | null },
  calls: [] as string[],
  requests: [] as { name: string; input: Record<string, unknown> }[],
  toastShow: vi.fn(),
  statusError: null as Error | null,
  statusRaw: null as unknown | null,
  saveError: null as Error | null,
  confirmDialogResult: false,
}));

const statusOf = () => state.statusRaw ?? {
  enabled: state.enabled,
  source: state.source,
  confirmedBaseUrl: state.confirmedBaseUrl,
  follow: { ...state.follow },
  custom: { ...state.custom },
  active: { ...state.active },
};

vi.mock("react-native", () => ({ Pressable: "Pressable", Text: "Text", View: "View", Platform: { OS: "web" }, AppState: { addEventListener: () => ({ remove() {} }) }, NativeModules: {}, TurboModuleRegistry: { get: () => null } }));
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract: { name: string }) => async (input: unknown) => {
    state.calls.push(contract.name);
    const record = (input ?? {}) as Record<string, unknown>;
    state.requests.push({ name: contract.name, input: record });
    if (contract.name === "bots.recommendations.status") {
      if (state.statusError) throw state.statusError;
      return statusOf();
    }
    if (contract.name === "bots.recommendations.enabled") {
      if (record.enabled === true && !state.active.ready) throw new Error("Confirm a ready recommendation gateway before enabling recommended replies.");
      state.enabled = record.enabled === true;
      return statusOf();
    }
    if (contract.name === "bots.recommendations.source") {
      const next = record.source === "custom" ? "custom" : "admin";
      if (next !== state.source) {
        state.source = next;
        state.enabled = false;
        state.confirmedBaseUrl = null;
        state.active = next === "custom"
          ? { baseUrl: state.custom.baseUrl, model: state.custom.model, ready: false, reason: state.custom.configured ? "not-confirmed" : "not-configured" }
          : { baseUrl: state.follow.baseUrl, model: state.follow.model, ready: false, reason: state.follow.available ? "not-confirmed" : state.follow.reason };
      }
      return statusOf();
    }
    if (contract.name === "bots.recommendations.custom.save") {
      if (state.saveError) throw state.saveError;
      const baseUrl = normalizeRecommendationBaseUrl(String(record.baseUrl ?? ""));
      if (!baseUrl) throw new Error("Enter a valid OpenAI-compatible gateway URL.");
      const model = String(record.model ?? "");
      const apiKey = String(record.apiKey ?? "");
      if (!apiKey && !(state.custom.configured && state.custom.baseUrl === baseUrl)) {
        throw new Error("Enter the API key again when changing the base URL.");
      }
      state.custom = { configured: true, baseUrl, model };
      if (state.source === "custom") {
        state.enabled = false;
        state.confirmedBaseUrl = null;
        state.active = { baseUrl, model, ready: false, reason: "not-confirmed" };
      }
      return statusOf();
    }
    if (contract.name === "bots.recommendations.custom.remove") {
      state.custom = { configured: false, baseUrl: null, model: null };
      if (state.source === "custom") {
        state.enabled = false;
        state.confirmedBaseUrl = null;
        state.active = { baseUrl: null, model: null, ready: false, reason: "not-configured" };
      }
      return statusOf();
    }
    if (contract.name === "bots.recommendations.confirm") {
      const normalized = normalizeRecommendationBaseUrl(String(record.baseUrl ?? ""));
      if (!normalized || normalized !== state.active.baseUrl) throw new Error("The gateway address changed. Review and confirm the current address.");
      state.confirmedBaseUrl = normalized;
      state.active = { ...state.active, ready: true, reason: null };
      return statusOf();
    }
    return statusOf();
  },
  defineTranslations: ({ resources }: { resources: unknown }) => ({ resources, message: () => "" }),
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
  SettingsSection: ({ children, title }: { children?: React.ReactNode; title?: string }) => React.createElement("SettingsSection", { title }, children),
  SettingsCard: ({ children }: { children?: React.ReactNode }) => React.createElement("SettingsCard", null, children),
  SettingsRow: (props: Record<string, unknown>) => React.createElement("SettingsRow", props),
  SettingsInput: (props: Record<string, unknown>) => React.createElement("SettingsInput", props),
  SettingsAction: (props: Record<string, unknown>) => React.createElement("SettingsAction", props),
  SettingsSelect: (props: Record<string, unknown>) => React.createElement("SettingsSelect", props),
  SettingsSwitch: (props: Record<string, unknown>) => React.createElement("SettingsSwitch", props),
  useToast: () => ({ show: state.toastShow, error: vi.fn() }),
}));
vi.mock("../client/native", () => ({
  confirmDialog: async () => state.confirmDialogResult,
  errorText: (error: unknown) => error instanceof Error ? error.message : String(error),
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: ReactTestRenderer | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  state.enabled = true;
  state.source = "admin";
  state.confirmedBaseUrl = null;
  state.follow = { baseUrl: "http://127.0.0.1:3425/v1", model: "claude-sonnet-4", available: true, reason: null };
  state.custom = { configured: false, baseUrl: null, model: null };
  state.active = { baseUrl: "http://127.0.0.1:3425/v1", model: "claude-sonnet-4", ready: false, reason: "not-confirmed" };
  state.calls = [];
  state.requests = [];
  state.toastShow.mockReset();
  state.statusError = null;
  state.statusRaw = null;
  state.saveError = null;
  state.confirmDialogResult = false;
});

const inputs = () => root!.root.findAllByType("SettingsInput" as never);
const inputByLabel = (label: string) => inputs().find((node) => node.props.label === label);
const actions = () => root!.root.findAllByType("SettingsAction" as never);
const actionByLabel = (label: string) => actions().find((node) => node.props.label === label);
const rows = () => root!.root.findAllByType("SettingsRow" as never);
const rowByLabel = (label: string) => rows().find((node) => node.props.label === label);
const toggle = () => root!.root.findAllByType("SettingsSwitch" as never).find((node) => node.props.label === "Recommended replies")!;
const sourceSelect = () => root!.root.findAllByType("SettingsSelect" as never).find((node) => node.props.label === "Model source")!;
const lastRequest = (name: string) => state.requests.filter((entry) => entry.name === name).at(-1)!;

async function mount() {
  await act(async () => {
    root = create(<RecommendationsSection colors={{ surface0: "#fff", surface1: "#eee", surface2: "#ddd", border: "#ccc", foreground: "#111", foregroundMuted: "#555", accent: "#00f" } as never} />);
    await Promise.resolve();
  });
}

describe("recommended replies settings section", () => {
  it("shows default-on before setup and still allows turning it off", async () => {
    state.follow = { baseUrl: null, model: null, available: false, reason: "not-configured" };
    state.active = { baseUrl: null, model: null, ready: false, reason: "not-configured" };
    await mount();
    expect(toggle().props.value).toBe(true);
    expect(toggle().props.disabled).toBe(false);
    expect(rowByLabel("Status")!.props.hint).toBe("Switch on · Not ready — nothing is sent until the gateway is configured and confirmed.");
    expect(rowByLabel("Gateway unavailable")!.props.hint).toBe("Save a gateway and model first.");
    expect(actionByLabel("Confirm gateway address")).toBeUndefined();

    await act(async () => { toggle().props.onValueChange(false); await Promise.resolve(); });
    expect(lastRequest("bots.recommendations.enabled").input).toEqual({ enabled: false });
    expect(toggle().props.value).toBe(false);
    expect(toggle().props.disabled).toBe(true);
    expect(rowByLabel("Status")!.props.hint).toBe("Switch off — no requests are sent.");
    expect(state.toastShow).toHaveBeenCalledWith("Recommended replies disabled.", { variant: "success" });
  });

  it("shows follow target/privacy/cost, explains when confirmation starts requests, and keeps off across reload", async () => {
    await mount();
    expect(toggle().props.value).toBe(true);
    expect(toggle().props.disabled).toBe(false);
    expect(rowByLabel("Status")!.props.hint).toBe("Switch on · Not ready — nothing is sent until the gateway is configured and confirmed.");
    expect(rowByLabel("Follow AdminBot target")!.props.hint).toContain("http://127.0.0.1:3425/v1 · claude-sonnet-4");
    const data = rowByLabel("Data sent for recommendations")!.props.hint as string;
    expect(data).toContain("http://127.0.0.1:3425/v1/chat/completions");
    expect(data).toContain("claude-sonnet-4");
    expect(data).toContain("1,200 characters");
    expect(data).toContain("may charge");
    expect(rowByLabel("Gateway confirmation")!.props.hint).toBe("Review and confirm the gateway address. Nothing is sent until it is confirmed.");
    expect(actionByLabel("Confirm gateway address")!.props.disabled).toBe(false);

    await act(async () => { actionByLabel("Confirm gateway address")!.props.onPress(); await Promise.resolve(); });
    expect(lastRequest("bots.recommendations.confirm").input).toEqual({ baseUrl: "http://127.0.0.1:3425/v1" });
    expect(rowByLabel("Gateway confirmation")!.props.hint).toContain("Confirmed. If the switch is on, requests to http://127.0.0.1:3425/v1/chat/completions with model claude-sonnet-4 start from subsequent new replies.");
    expect(rowByLabel("Status")!.props.hint).toBe("Switch on · Ready — subsequent new replies will request suggestions.");
    expect(toggle().props.value).toBe(true);

    await act(async () => { toggle().props.onValueChange(false); await Promise.resolve(); });
    expect(lastRequest("bots.recommendations.enabled").input).toEqual({ enabled: false });
    expect(toggle().props.value).toBe(false);
    expect(toggle().props.disabled).toBe(false);
    expect(rowByLabel("Status")!.props.hint).toBe("Switch off — no requests are sent.");
    expect(state.toastShow).toHaveBeenCalledWith("Recommended replies disabled.", { variant: "success" });

    await act(async () => { root!.unmount(); });
    root = undefined;
    await mount();
    expect(toggle().props.value).toBe(false);
    expect(toggle().props.disabled).toBe(false);
    expect(rowByLabel("Status")!.props.hint).toBe("Switch off — no requests are sent.");
    expect(actionByLabel("Confirm gateway address")).toBeUndefined();
    await act(async () => { toggle().props.onValueChange(true); await Promise.resolve(); });
    expect(lastRequest("bots.recommendations.enabled").input).toEqual({ enabled: true });
    expect(toggle().props.value).toBe(true);
    expect(rowByLabel("Status")!.props.hint).toBe("Switch on · Ready — subsequent new replies will request suggestions.");
    expect(state.toastShow).toHaveBeenCalledWith("Recommended replies enabled.", { variant: "success" });
  });

  it("keeps custom credentials write-only, requires a new key when the URL changes, and confirms before removal", async () => {
    await mount();
    await act(async () => { sourceSelect().props.onValueChange("custom"); await Promise.resolve(); });
    expect(lastRequest("bots.recommendations.source").input).toEqual({ source: "custom" });
    expect(rowByLabel("Current destination")!.props.hint).toBe("Not configured");
    expect(actionByLabel("Save custom gateway")!.props.disabled).toBe(true);
    expect(inputByLabel("Recommendation API key")!.props.secureTextEntry).toBe(true);
    expect(inputByLabel("Recommendation API key")!.props.initialValue).toBe("");

    await act(async () => { inputByLabel("Recommendation gateway URL")!.props.onChangeText("http://127.0.0.1:3425/v1"); });
    await act(async () => { inputByLabel("Recommendation model")!.props.onChangeText("model-a"); });
    await act(async () => { inputByLabel("Recommendation API key")!.props.onChangeText(KEY); });
    expect(actionByLabel("Save custom gateway")!.props.disabled).toBe(false);
    await act(async () => { actionByLabel("Save custom gateway")!.props.onPress(); await Promise.resolve(); });
    expect(lastRequest("bots.recommendations.custom.save").input).toEqual({
      baseUrl: "http://127.0.0.1:3425/v1", model: "model-a", apiKey: KEY,
    });
    expect(JSON.stringify(root!.toJSON())).not.toContain(KEY);
    expect(inputByLabel("Recommendation API key")!.props.initialValue).toBe("");

    await act(async () => { inputByLabel("Recommendation gateway URL")!.props.onChangeText("http://127.0.0.1:3426/v1"); });
    expect(rowByLabel("Base URL changed")!.props.hint).toContain("Enter the API key again");
    expect(actionByLabel("Save custom gateway")!.props.disabled).toBe(true);
    await act(async () => { inputByLabel("Recommendation API key")!.props.onChangeText("draft-key"); });
    expect(actionByLabel("Save custom gateway")!.props.disabled).toBe(false);

    state.saveError = new Error(`raw failure ${KEY}`);
    await act(async () => { actionByLabel("Save custom gateway")!.props.onPress(); await Promise.resolve(); });
    expect(rowByLabel("Status")!.props.error).toBe("Couldn't save the custom gateway.");
    expect(JSON.stringify(root!.toJSON())).not.toContain(KEY);
    expect(rowByLabel("Base URL changed")).toBeDefined();

    // A successful status refresh must not silently clear an unsaved key/URL draft.
    state.saveError = null;
    await act(async () => { actionByLabel("Confirm gateway address")!.props.onPress(); await Promise.resolve(); });
    expect(inputByLabel("Recommendation gateway URL")!.props.initialValue).toBe("http://127.0.0.1:3426/v1");
    expect(inputByLabel("Recommendation API key")!.props.initialValue).toBe("draft-key");

    state.confirmDialogResult = false;
    await act(async () => { actionByLabel("Remove custom gateway")!.props.onPress(); await Promise.resolve(); });
    expect(state.requests.filter((entry) => entry.name === "bots.recommendations.custom.remove")).toHaveLength(0);
    state.confirmDialogResult = true;
    await act(async () => { actionByLabel("Remove custom gateway")!.props.onPress(); await Promise.resolve(); });
    expect(state.requests.filter((entry) => entry.name === "bots.recommendations.custom.remove")).toHaveLength(1);
    expect(rowByLabel("Current destination")!.props.hint).toBe("Not configured");
  });

  it("shows a retry when status fails or has an unexpected shape, without exposing raw errors", async () => {
    state.statusError = new Error(`raw sk-secret ${KEY}`);
    await mount();
    expect(rowByLabel("Status")!.props.hint).toBe("Couldn't check recommendation settings.");
    expect(toggle()).toBeUndefined();
    expect(actionByLabel("Recommendation settings")).toBeDefined();
    expect(JSON.stringify(root!.toJSON())).not.toContain(KEY);

    await act(async () => { root!.unmount(); });
    root = undefined;
    state.statusError = null;
    state.statusRaw = { configured: false };
    await mount();
    expect(rowByLabel("Status")!.props.hint).toBe("Couldn't check recommendation settings.");
    expect(toggle()).toBeUndefined();
    expect(actionByLabel("Recommendation settings")).toBeDefined();
  });
});
