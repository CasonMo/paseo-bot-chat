import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  TelegramAccessSchema,
  channelRemoveRpc,
  channelSaveRpc,
  channelStatusRpc,
  channelTestRpc,
  type ChannelPlatformStatus,
  type ChannelStatus,
  type ChannelTargetKind,
} from "../../shared/channels";
import { redactSecrets } from "../../shared/activity";
import {
  DEFAULT_JEV_BASE_URL,
  DEFAULT_JEV_MODEL,
  jevModeRpc,
  jevDebugRpc,
  jevRemoveRpc,
  jevSaveRpc,
  jevStatusRpc,
  jevSystemOneEndpoint,
  normalizeJevBaseUrl,
  type JevStatus,
  type RoomRoutingMode,
} from "../../shared/room-routing";
import {
  normalizeRecommendationBaseUrl,
  recommendationConfirmRpc,
  recommendationCustomRemoveRpc,
  recommendationCustomSaveRpc,
  recommendationEnabledRpc,
  recommendationSourceRpc,
  recommendationStatusRpc,
  type RecommendationSource,
  type RecommendationStatus,
} from "../../shared/recommendations";
import { confirmDialog, errorText } from "../native";
import { ui } from "../typography";
import { t } from "../i18n";

type Colors = PluginTheme["colors"];

/** Long disclosures stay folded: one line to open, the full text only when asked for. */
function Disclosure({ colors, label, text }: { colors: Colors; label: string; text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <View style={{ paddingHorizontal: 16, paddingVertical: 12, gap: 8 }}>
      <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ expanded: open }} onPress={() => setOpen((value) => !value)} style={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 32 }}>
        <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
        <Text style={{ flex: 1, fontSize: ui(13), fontWeight: "500", color: colors.foreground }}>{label}</Text>
      </Pressable>
      {open ? <Text style={{ fontSize: ui(12), lineHeight: 18, color: colors.foregroundMuted }}>{text}</Text> : null}
    </View>
  );
}

function jevSaveError(error: unknown): string {
  switch (errorText(error).replace(/\.$/, "")) {
    case "Enter a valid Jev API key": return t("Enter a valid Jev API key.");
    case "Enter a valid Jev API base URL": return t("Enter a valid Jev API base URL.");
    case "Enter a valid Jev model": return t("Enter a valid Jev model.");
    case "Enter the Jev API key again when changing the base URL": return t("Enter the Jev API key again when changing the base URL.");
    case "Reopen Jev settings and enter the base URL and model again": return t("Reopen Jev settings and enter the base URL and model again.");
    default: return t("Couldn't save the Jev settings.");
  }
}

function jevModeError(error: unknown): string {
  switch (errorText(error).replace(/\.$/, "")) {
    case "Save a Jev API key before enabling Jev routing": return t("Save a Jev API key before enabling Jev routing.");
    default: return t("Couldn't update the routing mode.");
  }
}

function isRecommendationStatus(value: unknown): value is RecommendationStatus {
  if (!value || typeof value !== "object") return false;
  const status = value as Partial<RecommendationStatus>;
  return typeof status.enabled === "boolean"
    && (status.source === "admin" || status.source === "custom")
    && !!status.follow
    && !!status.custom
    && !!status.active;
}

function recommendationError(error: unknown, fallback: string): string {
  switch (errorText(error).replace(/\.$/, "")) {
    case "Official System One addresses can't be used for recommended replies": return t("Official System One addresses can't be used for recommended replies.");
    case "Enter a valid OpenAI-compatible gateway URL": return t("Enter a valid OpenAI-compatible gateway URL.");
    case "Enter a valid model": return t("Enter a valid model.");
    case "Enter a valid API key": return t("Enter a valid API key.");
    case "Enter an API key": return t("Enter an API key.");
    case "Enter the API key again when changing the base URL": return t("Enter the API key again when changing the base URL.");
    case "Confirm a ready recommendation gateway before enabling recommended replies": return t("Confirm a ready recommendation gateway before enabling recommended replies.");
    case "The gateway address changed. Review and confirm the current address": return t("The gateway address changed. Review and confirm the current address.");
    case "The recommendation gateway isn't ready": return t("The recommendation gateway isn't ready.");
    case "Choose a valid recommendation source": return t("Choose a valid recommendation source.");
    case "Enter a valid gateway URL": return t("Enter a valid gateway URL.");
    default: return t(fallback);
  }
}

function recommendationReasonText(reason: RecommendationStatus["active"]["reason"]): string {
  switch (reason) {
    case "not-configured": return t("Save a gateway and model first.");
    case "official-gateway": return t("Recommended replies cannot use the official System One endpoint. Choose a custom gateway.");
    case "missing-model": return t("No active local AdminBot model is available. Choose a custom gateway or configure AdminBot.");
    case "not-confirmed": return t("Review and confirm the gateway address. Nothing is sent until it is confirmed.");
    case "unavailable": return t("Couldn't read the Jev settings. Try again.");
    default: return "";
  }
}

function recommendationStatusText(enabled: boolean, ready: boolean): string {
  if (!enabled) return t("Switch off — no requests are sent.");
  if (ready) return t("Switch on · Ready — subsequent new replies will request suggestions.");
  return t("Switch on · Not ready — nothing is sent until the gateway is configured and confirmed.");
}

/** Host-wide optional quick replies shown under the latest bot reply. */
export function RecommendationsSection({ colors }: { colors: Colors }) {
  const status = useRpc(recommendationStatusRpc);
  const setEnabled = useRpc(recommendationEnabledRpc);
  const setSource = useRpc(recommendationSourceRpc);
  const saveCustom = useRpc(recommendationCustomSaveRpc);
  const removeCustom = useRpc(recommendationCustomRemoveRpc);
  const confirmGatewayRpc = useRpc(recommendationConfirmRpc);
  const toast = useToast();
  const [statusState, setStatusState] = useState<"loading" | "ready" | "failed">("loading");
  const [enabled, setEnabledState] = useState(false);
  const [source, setSourceState] = useState<RecommendationSource>("admin");
  const [confirmedBaseUrl, setConfirmedBaseUrl] = useState<string | null>(null);
  const [follow, setFollow] = useState<RecommendationStatus["follow"] | null>(null);
  const [custom, setCustom] = useState<RecommendationStatus["custom"] | null>(null);
  const [active, setActive] = useState<RecommendationStatus["active"] | null>(null);
  const [customBaseUrl, setCustomBaseUrl] = useState("");
  const [customModel, setCustomModel] = useState("");
  const [customKey, setCustomKey] = useState("");
  const [customFormKey, setCustomFormKey] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);

  const applyStatus = (result: RecommendationStatus, syncCustomForm = false) => {
    if (!mounted.current) return;
    if (!isRecommendationStatus(result)) {
      setStatusState("failed");
      return;
    }
    setEnabledState(result.enabled);
    setSourceState(result.source);
    setConfirmedBaseUrl(result.confirmedBaseUrl ?? null);
    setFollow(result.follow);
    setCustom(result.custom);
    setActive(result.active);
    setStatusState("ready");
    if (syncCustomForm) {
      setCustomBaseUrl(result.custom.baseUrl ?? "");
      setCustomModel(result.custom.model ?? "");
      setCustomKey("");
      setCustomFormKey((current) => current + 1);
    }
  };

  const loadStatus = async () => {
    setStatusState("loading");
    setBusy("rec-refresh");
    setError(null);
    try {
      const result = await status({});
      if (!mounted.current) return;
      if (!isRecommendationStatus(result)) {
        setStatusState("failed");
        return;
      }
      applyStatus(result, true);
    } catch {
      if (mounted.current) setStatusState("failed");
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  useEffect(() => {
    mounted.current = true;
    void loadStatus();
    return () => { mounted.current = false; };
  }, []);

  const changeEnabled = async (next: boolean) => {
    if (busy || statusState !== "ready" || (next && !active?.ready)) return;
    setBusy("rec-enabled");
    setError(null);
    try {
      const result = await setEnabled({ enabled: next });
      applyStatus(result);
      if (mounted.current) toast.show(t(result.enabled ? "Recommended replies enabled." : "Recommended replies disabled."), { variant: "success" });
    } catch (err) {
      if (mounted.current) setError(recommendationError(err, "Couldn't update recommended replies."));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const changeSource = async (next: RecommendationSource) => {
    if (busy || statusState !== "ready" || next === source) return;
    setBusy("rec-source");
    setError(null);
    try {
      const result = await setSource({ source: next });
      applyStatus(result);
    } catch (err) {
      if (mounted.current) setError(recommendationError(err, "Couldn't update recommendation settings."));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const saveCustomSettings = async () => {
    setBusy("rec-save");
    setError(null);
    try {
      const result = await saveCustom({ baseUrl: customBaseUrl.trim(), model: customModel.trim(), apiKey: customKey.trim() });
      applyStatus(result, true);
      if (mounted.current) toast.show(t("Custom recommendation gateway saved."), { variant: "success" });
    } catch (err) {
      if (mounted.current) setError(recommendationError(err, "Couldn't save the custom gateway."));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const removeCustomSettings = () => confirmDialog({
    title: t("Remove custom recommendation gateway?"),
    message: t("Removes the saved custom URL, model and API key from this host. Jev settings stay unchanged."),
    confirmLabel: t("Remove"),
    destructive: true,
  }).then((confirmed) => {
    if (!confirmed) return;
    void (async () => {
      setBusy("rec-remove");
      setError(null);
      try {
        const result = await removeCustom({});
        applyStatus(result, true);
        if (mounted.current) toast.show(t("Custom recommendation gateway removed."), { variant: "success" });
      } catch (err) {
        if (mounted.current) setError(recommendationError(err, "Couldn't remove the custom gateway."));
      } finally {
        if (mounted.current) setBusy(null);
      }
    })();
  });

  const confirmGateway = async () => {
    if (busy || !active?.baseUrl) return;
    setBusy("rec-confirm");
    setError(null);
    try {
      const result = await confirmGatewayRpc({ baseUrl: active.baseUrl });
      applyStatus(result);
      if (mounted.current) toast.show(t("Recommendation gateway confirmed."), { variant: "success" });
    } catch (err) {
      if (mounted.current) setError(recommendationError(err, "Couldn't confirm the recommendation gateway."));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const normalizedCustomUrl = normalizeRecommendationBaseUrl(customBaseUrl);
  const customUrlChanged = Boolean(custom?.configured && normalizedCustomUrl !== custom.baseUrl);
  const canSaveCustom = !busy && statusState === "ready" && !!customBaseUrl.trim() && !!customModel.trim()
    && (custom?.configured ? !customUrlChanged || !!customKey.trim() : !!customKey.trim());
  const confirmed = Boolean(active?.baseUrl && confirmedBaseUrl === active.baseUrl);
  const availableTarget = Boolean(active?.baseUrl && active.model && (active.ready || active.reason === "not-confirmed"));
  const endpoint = active?.baseUrl ? `${active.baseUrl}/chat/completions` : null;
  const statusHint = recommendationStatusText(enabled, !!active?.ready);

  return (
    <SettingsSection
      title={t("Recommended replies")}
      info={t("Optional quick replies under the latest bot reply.")}
    >
      <SettingsCard>
        <Disclosure colors={colors} label={t("How recommended replies work")} text={t("Host-wide optional quick replies shown under the latest bot reply in the timeline. On by default for new installs; nothing is generated or sent until the gateway is configured and confirmed, and you can turn it off at any time.")} />
        <SettingsRow
          label={t("Status")}
          hint={statusState === "failed" ? t("Couldn't check recommendation settings.") : statusState === "loading" ? t("Checking recommendation settings…") : statusHint}
          error={error}
        />
        {statusState === "failed" ? (
          <SettingsAction
            label={t("Recommendation settings")}
            hint={t("Couldn't check recommendation settings.")}
            actionLabel={busy === "rec-refresh" ? t("Loading…") : t("Retry")}
            disabled={busy !== null}
            onPress={() => void loadStatus()}
          />
        ) : null}
        {statusState === "ready" && active && follow && custom ? (
          <>
            <SettingsSwitch
              label={t("Recommended replies")}
              hint={t("Sends only the sanitized reply text (up to 1,200 characters) to the confirmed gateway.")}
              value={enabled}
              disabled={busy !== null || (!enabled && !active.ready)}
              onValueChange={(next) => void changeEnabled(next)}
            />
            <SettingsSelect
              label={t("Model source")}
              hint={t("Follow AdminBot uses the active local AdminBot model with the configured custom Jev gateway and key. Custom uses a separate OpenAI-compatible gateway and key.")}
              value={source}
              options={[
                { label: t("Follow AdminBot"), value: "admin" },
                { label: t("Custom OpenAI-compatible gateway"), value: "custom" },
              ]}
              disabled={busy !== null}
              onValueChange={(value) => void changeSource(value)}
            />
            {source === "admin" ? (
              <>
                <SettingsRow
                  label={t("Follow AdminBot target")}
                  hint={follow.baseUrl
                    ? `${follow.baseUrl} · ${follow.model ?? t("Model unavailable")}`
                    : recommendationReasonText(follow.reason)}
                />
                {!follow.available && follow.baseUrl && follow.reason ? (
                  <SettingsRow label={t("Gateway unavailable")} hint={recommendationReasonText(follow.reason)} />
                ) : null}
              </>
            ) : (
              <>
                <SettingsRow
                  label={t("Current destination")}
                  hint={custom.configured && custom.baseUrl && custom.model ? `${custom.baseUrl}/chat/completions · ${custom.model}` : t("Not configured")}
                />
                {customUrlChanged ? (
                  <SettingsRow
                    label={t("Base URL changed")}
                    hint={t("Enter the API key again to save a different base URL.")}
                  />
                ) : null}
                <SettingsInput
                  key={`recommendation-url:${customFormKey}`}
                  label={t("Recommendation gateway URL")}
                  initialValue={customBaseUrl}
                  placeholder="https://example.com/v1"
                  hint={t("OpenAI-compatible API root. HTTPS, or HTTP on 127.0.0.1, [::1] or localhost, is allowed. A bare origin uses /v1; do not include /chat/completions or the official System One address. Changing the URL requires re-entering the API key.")}
                  disabled={busy !== null}
                  onChangeText={setCustomBaseUrl}
                />
                <SettingsInput
                  key={`recommendation-model:${customFormKey}`}
                  label={t("Recommendation model")}
                  initialValue={customModel}
                  placeholder="gpt-4o-mini"
                  hint={t("Model ID sent as entered. The gateway must support OpenAI-compatible POST /chat/completions.")}
                  disabled={busy !== null}
                  onChangeText={setCustomModel}
                />
                <SettingsInput
                  key={`recommendation-key:${customFormKey}`}
                  label={t("Recommendation API key")}
                  initialValue={customKey}
                  placeholder={custom.configured ? t("Saved; enter a new key to replace") : t("Paste your API key")}
                  secureTextEntry
                  disabled={busy !== null}
                  onChangeText={setCustomKey}
                />
                <SettingsAction
                  label={t("Save custom gateway")}
                  hint={t("Stored on this host only in a separate 0600 file. The key is never shown again or added to bots, exports, or logs. Changing settings disables recommendations until you confirm the address again.")}
                  actionLabel={busy === "rec-save" ? t("Saving…") : t("Save")}
                  disabled={!canSaveCustom}
                  onPress={() => void saveCustomSettings()}
                />
                {custom.configured ? (
                  <SettingsAction
                    label={t("Remove custom gateway")}
                    hint={t("Removes the saved custom URL, model and API key from this host. Jev settings stay unchanged.")}
                    actionLabel={busy === "rec-remove" ? t("Removing…") : t("Remove")}
                    disabled={busy !== null}
                    onPress={() => void removeCustomSettings()}
                  />
                ) : null}
              </>
            )}
            {availableTarget && active.baseUrl && active.model && endpoint ? (
              <>
                <SettingsRow
                  label={t("Data sent for recommendations")}
                  hint={t("The gateway {{endpoint}} (model {{model}}) receives only the sanitized final reply text, up to 1,200 characters, from normal completed private or group replies. It does not receive chat history, your original message, drafts, tools, attachments, system prompts, cards, internal notices, or keys. Your gateway provider may charge for these requests.", { endpoint, model: active.model })}
                />
                <SettingsRow
                  label={t("Gateway confirmation")}
                  hint={confirmed
                    ? t("Confirmed. If the switch is on, requests to {{endpoint}} with model {{model}} start from subsequent new replies.", { endpoint, model: active.model })
                    : t("Review and confirm the gateway address. Nothing is sent until it is confirmed.")}
                />
                {!confirmed ? (
                  <SettingsAction
                    label={t("Confirm gateway address")}
                    hint={t("Explicitly confirms requests to this gateway for recommended replies. If the address changes, confirm it again.")}
                    actionLabel={busy === "rec-confirm" ? t("Confirming…") : t("Confirm")}
                    disabled={busy !== null}
                    onPress={() => void confirmGateway()}
                  />
                ) : null}
              </>
            ) : (
              <SettingsRow
                label={t("Gateway unavailable")}
                hint={recommendationReasonText(active.reason)}
              />
            )}
          </>
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}

/** Host-wide message routing choice plus the host-only Jev endpoint, model and key. */
export function JevRoutingSection({ colors }: { colors: Colors }) {
  const status = useRpc(jevStatusRpc);
  const save = useRpc(jevSaveRpc);
  const remove = useRpc(jevRemoveRpc);
  const setRouting = useRpc(jevModeRpc);
  const setDebug = useRpc(jevDebugRpc);
  const toast = useToast();
  const [configured, setConfigured] = useState(false);
  const [mode, setMode] = useState<RoomRoutingMode>("admin");
  const [debug, setDebugState] = useState(false);
  const [statusState, setStatusState] = useState<"loading" | "ready" | "failed">("loading");
  const [baseUrl, setBaseUrl] = useState(DEFAULT_JEV_BASE_URL);
  const [model, setModel] = useState(DEFAULT_JEV_MODEL);
  const [savedBaseUrl, setSavedBaseUrl] = useState(DEFAULT_JEV_BASE_URL);
  const [savedModel, setSavedModel] = useState(DEFAULT_JEV_MODEL);
  const [apiKey, setApiKey] = useState("");
  const [formKey, setFormKey] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);

  const applyStatus = (result: JevStatus) => {
    const nextBaseUrl = result.baseUrl || DEFAULT_JEV_BASE_URL;
    const nextModel = result.model || DEFAULT_JEV_MODEL;
    setConfigured(result.configured);
    setMode(result.mode === "jev" ? "jev" : "admin");
    setDebugState(result.debug === true);
    setBaseUrl(nextBaseUrl);
    setModel(nextModel);
    setSavedBaseUrl(nextBaseUrl);
    setSavedModel(nextModel);
    setApiKey("");
    setStatusState("ready");
    setFormKey((current) => current + 1);
  };

  const loadStatus = async () => {
    setStatusState("loading");
    setBusy("jev-refresh");
    setError(null);
    try {
      const result = await status({});
      if (mounted.current) applyStatus(result);
    } catch {
      if (mounted.current) setStatusState("failed");
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  useEffect(() => {
    mounted.current = true;
    void loadStatus();
    return () => { mounted.current = false; };
  }, []);

  const saveSettings = async () => {
    setBusy("jev-save");
    setError(null);
    try {
      const result = await save({ apiKey: apiKey.trim(), baseUrl: baseUrl.trim(), model: model.trim() });
      if (!mounted.current) return;
      applyStatus(result);
      toast.show(t("Jev settings saved."), { variant: "success" });
    } catch (err) {
      if (mounted.current) setError(jevSaveError(err));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const removeKey = () => confirmDialog({
    title: t("Remove Jev key?"),
    message: t("Removes the saved key from this host and switches all rooms back to AdminBot."),
    confirmLabel: t("Remove"),
    destructive: true,
  }).then((confirmed) => {
    if (!confirmed) return;
    void (async () => {
      setBusy("jev-remove");
      setError(null);
      try {
        const result = await remove({});
        if (!mounted.current) return;
        applyStatus(result);
        toast.show(t("Jev key removed."), { variant: "success" });
      } catch {
        if (mounted.current) setError(t("Couldn't update the Jev settings."));
      } finally {
        if (mounted.current) setBusy(null);
      }
    })();
  });
  const changeMode = async (next: RoomRoutingMode) => {
    if (busy || next === mode || (next === "jev" && !configured)) return;
    setBusy("jev-mode");
    setError(null);
    try {
      const result = await setRouting({ mode: next });
      if (!mounted.current) return;
      applyStatus(result);
      toast.show(result.mode === "jev" ? t("Jev routing enabled.") : t("AdminBot routing enabled."), { variant: "success" });
    } catch (err) {
      if (mounted.current) setError(jevModeError(err));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };
  const changeDebug = async (enabled: boolean) => {
    if (busy || statusState !== "ready") return;
    setBusy("jev-debug");
    setError(null);
    try {
      const result = await setDebug({ enabled });
      if (!mounted.current) return;
      setDebugState(result.debug === true);
    } catch {
      if (mounted.current) setError(t("Couldn't update the Jev debug setting."));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };
  const normalizedBaseUrl = normalizeJevBaseUrl(baseUrl);
  const targetChanged = configured && normalizedBaseUrl !== null && normalizedBaseUrl !== savedBaseUrl;
  const savedEndpoint = jevSystemOneEndpoint(savedBaseUrl);
  const canSave = !busy && statusState === "ready" && !!baseUrl.trim() && !!model.trim()
    && (configured ? !targetChanged || !!apiKey.trim() : !!apiKey.trim());

  return (
    <SettingsSection
      title={t("Message routing")}
      info={t("Host-wide routing applies to every group chat.")}
    >
      <SettingsCard>
        <Disclosure colors={colors} label={t("How routing works")} text={t("Host-wide routing applies to every group chat. AdminBot sends unnamed plain messages to the room lead using each surface's existing owner order and never calls Jev. Explicit @mentions, @everyone, task topics, queued retries, fixed targets, bot handoffs and follow-ups keep their own targets. With Jev, the saved endpoint receives the current plain message text, up to 6 recent user/assistant messages from the same topic (4,000 characters total including labels; assistant messages are labeled with their anonymous candidate option), and candidate roles/descriptions under code names (option_1, …), not separately by bot name or ID. Topic history excludes structured quotes, attachments, card replies, relay/internal notices, imported context and system prompts. For a same-topic follow-up, Jev prefers the recent actual replier unless a new message was delivered to a single member who has not replied yet, and clear topic changes go through duty routing. After a completed normal room reply, Jev may also check whether the request still leaves a concrete pending next step and dispatch at most one member; low-confidence selection returns once to a real same-topic requester, otherwise a takeover notice is shown. Secret redaction runs before truncation, but it is not absolute and identity details written in the message text or history may still be sent, so do not enter sensitive information. The 0.8 confidence cutoff is an initial heuristic, not a calibrated accuracy guarantee.")} />
        <SettingsRow
          label={t("Status")}
          hint={statusState === "failed" ? t("Couldn't check the Jev key status.") : statusState === "loading" ? t("Checking the Jev key…") : configured ? t("Configured") : t("Not configured")}
          error={error}
        />
        {statusState === "failed" ? (
          <SettingsAction
            label={t("Jev key status")}
            hint={t("Couldn't check the Jev key status.")}
            actionLabel={busy === "jev-refresh" ? t("Loading…") : t("Retry")}
            disabled={busy !== null}
            onPress={() => void loadStatus()}
          />
        ) : null}
        {statusState === "ready" ? (
          <>
            <SettingsSelect
              label={t("Routing")}
              hint={configured
                ? t("Applies to every group chat on this host. Only plain user messages without an @ are routed. Telegram keeps its own inbound routing and receives no Jev debug cards.")
                : t("Save a Jev API key below before enabling Jev routing.")}
              value={mode}
              options={[
                { label: t("AdminBot"), value: "admin" },
                { label: t("Jev"), value: "jev" },
              ]}
              disabled={busy !== null || !configured}
              onValueChange={(value) => void changeMode(value)}
            />
            <SettingsRow
              label={t("Current destination")}
              hint={configured && savedEndpoint ? `${savedEndpoint} · ${savedModel}` : t("Not configured")}
            />
            {configured && savedEndpoint ? (
              <Disclosure colors={colors} label={t("Data sent to Jev")} text={t("The saved endpoint {{endpoint}} (model {{model}}) receives the current plain message text, up to 6 recent user/assistant messages from this topic (4,000 characters total including labels; assistant messages are labeled with their anonymous candidate option), and candidate roles/descriptions under code names (option_1, …) instead of bot names or IDs. Structured quotes, attachments, card replies, relay/internal notices, imported context and system prompts are not included in that history. After a completed normal room reply, when Jev is enabled, the same endpoint also receives that final reply, the request it answers (up to 600 characters), up to 6 recent same-topic messages, and candidate roles/descriptions to check for a concrete pending next step; explicit mentions, receipts, ask_bot delegations, pending cards and task topics are skipped. Secret redaction runs before truncation, but it is not absolute and identity details written in the message text or history may still be sent, so do not enter sensitive information.", { endpoint: savedEndpoint, model: savedModel })} />
            ) : null}
            {targetChanged ? (
              <SettingsRow
                label={t("Base URL changed")}
                hint={t("Enter the Jev API key again to save a different base URL.")}
              />
            ) : null}
            <SettingsInput
              key={`jev-base-url:${formKey}`}
              label={t("Jev base URL")}
              initialValue={baseUrl}
              placeholder={DEFAULT_JEV_BASE_URL}
              hint={t("API root. A bare origin uses /v1; /systemone is added automatically. Only HTTPS, or HTTP on 127.0.0.1, [::1] or localhost, is allowed. Changing the host, port or path requires re-entering the API key.")}
              disabled={busy !== null}
              onChangeText={setBaseUrl}
            />
            <SettingsInput
              key={`jev-model:${formKey}`}
              label={t("Jev model")}
              initialValue={model}
              placeholder={DEFAULT_JEV_MODEL}
              hint={t("Model ID sent as entered, for example jev-latest or provider/model.")}
              disabled={busy !== null}
              onChangeText={setModel}
            />
            <SettingsInput
              key={`jev-key:${formKey}`}
              label={t("Jev API key")}
              initialValue={apiKey}
              placeholder={configured ? t("Saved; enter a new key to replace") : t("Paste your Jev API key")}
              secureTextEntry
              disabled={busy !== null}
              onChangeText={setApiKey}
            />
            <SettingsAction
              label={t("Save Jev settings")}
              hint={t("Stored on this host only. It is never added to bots, exports, or logs. Saving a key does not enable Jev routing.")}
              actionLabel={busy === "jev-save" ? t("Saving…") : configured ? t("Replace") : t("Save")}
              disabled={!canSave}
              onPress={() => void saveSettings()}
            />
            {configured ? (
              <SettingsAction
                label={t("Remove Jev key")}
                hint={t("Removing the key switches all rooms back to AdminBot.")}
                actionLabel={busy === "jev-remove" ? t("Removing…") : t("Remove")}
                disabled={busy !== null}
                onPress={() => void removeKey()}
              />
            ) : null}
            <SettingsSwitch
              label={t("Show Jev routing debug")}
              hint={t("Shows compact Jev routing decisions under matching user messages in rooms and external chats, including fallbacks. Kept only in this host's memory (up to 100 decisions for 30 minutes); turning it off clears them immediately, restarts do not restore them, and cards already sent to WeCom or Feishu cannot be recalled.")}
              value={debug}
              disabled={busy !== null}
              onValueChange={(enabled) => void changeDebug(enabled)}
            />
          </>
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}

function statusText(status: ChannelPlatformStatus): string {
  if (!status.configured) return t("Not configured");
  if (status.state === "connected") return t("Connected as {{account}}", { account: status.account ?? "" });
  if (status.state === "connecting") return t("Connecting…");
  if (status.state === "error") return t("Connection failed");
  return t("Not configured");
}

/** A bot's or room's WeCom, Feishu, and Telegram connections, shown inside its own settings. */
export function ChannelsSection({ colors, targetKind, targetId, room = false }: { colors: Colors; targetKind: ChannelTargetKind; targetId: string; room?: boolean }) {
  const status = useRpc(channelStatusRpc);
  const save = useRpc(channelSaveRpc);
  const remove = useRpc(channelRemoveRpc);
  const test = useRpc(channelTestRpc);
  const toast = useToast();
  const [statuses, setStatuses] = useState<ChannelStatus[]>([]);
  const [wecomBotId, setWecomBotId] = useState("");
  const [wecomSecret, setWecomSecret] = useState("");
  const [feishuAppId, setFeishuAppId] = useState("");
  const [feishuSecret, setFeishuSecret] = useState("");
  const [telegramToken, setTelegramToken] = useState("");
  const [accessText, setAccessText] = useState("");
  const [fieldVersion, setFieldVersion] = useState(0);
  const [locale, setLocale] = useState<"en" | "zh" | "pt">("en");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);

  const current = statuses.find((entry) => entry.targetKind === targetKind && entry.targetId === targetId);
  const wecom = current?.wecom;
  const feishu = current?.feishu;
  const telegram = current?.telegram;

  const refresh = async () => {
    try {
      const result = await status({});
      if (mounted.current) {
        setStatuses(result.bindings);
        if (result.locale) setLocale(result.locale);
        setError(null);
      }
    } catch (err) {
      if (mounted.current) setError(redactSecrets(errorText(err)));
    }
  };

  useEffect(() => {
    mounted.current = true;
    void refresh();
    const timer = setInterval(() => void refresh(), 2500);
    return () => {
      mounted.current = false;
      clearInterval(timer);
    };
  }, [targetKind, targetId]);

  useEffect(() => {
    setWecomBotId(wecom?.account ?? "");
    setWecomSecret("");
    setFeishuAppId(feishu?.account ?? "");
    setFeishuSecret("");
    setTelegramToken("");
    setAccessText("");
    setError(null);
  }, [targetKind, targetId, wecom?.account, feishu?.account, telegram?.account]);

  const run = async (label: string, action: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    try {
      await action();
      await refresh();
    } catch (err) {
      setError(redactSecrets(errorText(err)));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const saveWecom = () =>
    run("wecom-save", async () => {
      await save({ targetKind, targetId, wecom: { botId: wecomBotId, secret: wecomSecret.trim() || undefined } });
      setWecomSecret("");
      toast.show(t("WeCom connection saved."), { variant: "success" });
    });

  const saveFeishu = () =>
    run("feishu-save", async () => {
      await save({ targetKind, targetId, feishu: { appId: feishuAppId, appSecret: feishuSecret.trim() || undefined } });
      setFeishuSecret("");
      toast.show(t("Feishu connection saved."), { variant: "success" });
    });

  const saveTelegram = () =>
    run("telegram-save", async () => {
      const token = telegramToken.trim() || undefined;
      const entries = accessText.trim();
      const access = entries ? entries.split(/[,，\s]+/) : undefined;
      if (access && !TelegramAccessSchema.safeParse(access).success) {
        throw new Error(t("Enter user IDs or negative group ID:user ID pairs, separated by commas."));
      }
      if ((access || (token && telegram?.configured)) && !await confirmDialog({
        title: t("Replace Telegram access?"),
        message: t("Approved senders can read private topics and run bots. Everyone in an approved group can see replies. Changing the token or list resets subscriptions. A new token without a list blocks everyone."),
        confirmLabel: t("Save"), destructive: true,
      })) return;
      await save({ targetKind, targetId, telegram: { token, access } });
      setAccessText("");
      setFieldVersion((version) => version + 1);
      setTelegramToken("");
      toast.show(t("Telegram connection saved."), { variant: "success" });
    });

  return (
    <>
      {targetKind === "global" ? (
        <SettingsSection title={t("External chat")}>
          <SettingsCard>
            <SettingsSelect
              label={t("External message language")}
              hint={t("Applies to all devices and channels. Model replies are unchanged.")}
              value={locale}
              disabled={!!busy}
              options={[
                { label: t("English"), value: "en" },
                { label: t("Chinese"), value: "zh" },
                { label: t("Brazilian Portuguese"), value: "pt" },
              ]}
              onValueChange={(value) => void run("language", async () => {
                if (!await confirmDialog({ title: t("Change external message language?"), message: t("Applies to all devices and channels. Model replies are unchanged."), confirmLabel: t("Save") })) return;
                await save({ targetKind, targetId, locale: value });
                setLocale(value);
              })}
            />
          </SettingsCard>
        </SettingsSection>
      ) : null}
      {error ? (
        <SettingsSection title={t("Error")}>
          <SettingsCard>
            <SettingsRow label={t("Couldn't update the connection")} error={error} />
            <SettingsAction
              label={t("Connection status")}
              hint={t("Reload the saved channel connections.")}
              actionLabel={t("Retry")}
              onPress={() => void refresh()}
            />
          </SettingsCard>
        </SettingsSection>
      ) : null}
      <SettingsSection title={t("WeCom")} info={t("Create an intelligent robot in WeCom, then paste its Bot ID and Secret here.")}>
        <SettingsCard>
          <SettingsInput
            key={`wecom:${targetKind}:${targetId}:${wecom?.account ?? ""}`}
            label={t("Bot ID")}
            initialValue={wecomBotId}
            placeholder="xxxxxxxx"
            onChangeText={setWecomBotId}
          />
          <SettingsInput
            key={`wecom-secret:${targetKind}:${targetId}:${wecom?.account ?? ""}`}
            label={t("Secret")}
            initialValue={wecomSecret}
            placeholder={wecom?.configured ? t("Saved; leave blank to keep") : t("Bot secret")}
            secureTextEntry
            onChangeText={setWecomSecret}
          />
          <SettingsRow label={t("Status")} hint={wecom ? statusText(wecom) : t("Not configured")} error={wecom?.error ?? null} />
          <SettingsAction label={t("WeCom connection")} hint={t("Secrets stay on this host.")} actionLabel={busy === "wecom-save" ? t("Saving…") : t("Save")} disabled={!!busy || !wecomBotId.trim()} onPress={() => void saveWecom()} />
          {wecom?.configured ? (
            <>
              <SettingsAction label={t("Test connection")} actionLabel={busy === "wecom-test" ? t("Testing…") : t("Test")} disabled={!!busy} onPress={() => void run("wecom-test", async () => { await test({ targetKind, targetId, platform: "wecom" }); })} />
              <SettingsAction label={t("Remove WeCom")} hint={t("Stops this connection and deletes its secret.")} actionLabel={t("Remove")} disabled={!!busy} onPress={() => void confirmDialog({ title: t("Remove WeCom?"), message: t("Stops this connection and deletes its saved secret."), confirmLabel: t("Remove"), destructive: true }).then((confirmed) => { if (confirmed) void run("wecom-remove", async () => { await remove({ targetKind, targetId, platform: "wecom" }); }); })} />
            </>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("Feishu")} info={t("Enable the bot capability and long-connection events in the Feishu developer console, then paste the App ID and App Secret.")}>
        <SettingsCard>
          <SettingsInput
            key={`feishu:${targetKind}:${targetId}:${feishu?.account ?? ""}`}
            label={t("App ID")}
            initialValue={feishuAppId}
            placeholder="cli_xxxxxxxxxxxxxxxx"
            onChangeText={setFeishuAppId}
          />
          <SettingsInput
            key={`feishu-secret:${targetKind}:${targetId}:${feishu?.account ?? ""}`}
            label={t("App secret")}
            initialValue={feishuSecret}
            placeholder={feishu?.configured ? t("Saved; leave blank to keep") : t("App secret")}
            secureTextEntry
            onChangeText={setFeishuSecret}
          />
          <SettingsRow label={t("Status")} hint={feishu ? statusText(feishu) : t("Not configured")} error={feishu?.error ?? null} />
          <SettingsAction label={t("Feishu connection")} hint={t("Requires event subscription mode: long connection.")} actionLabel={busy === "feishu-save" ? t("Saving…") : t("Save")} disabled={!!busy || !feishuAppId.trim()} onPress={() => void saveFeishu()} />
          {feishu?.configured ? (
            <>
              <SettingsAction label={t("Test connection")} actionLabel={busy === "feishu-test" ? t("Testing…") : t("Test")} disabled={!!busy} onPress={() => void run("feishu-test", async () => { await test({ targetKind, targetId, platform: "feishu" }); })} />
              <SettingsAction label={t("Remove Feishu")} hint={t("Stops this connection and deletes its secret.")} actionLabel={t("Remove")} disabled={!!busy} onPress={() => void confirmDialog({ title: t("Remove Feishu?"), message: t("Stops this connection and deletes its saved secret."), confirmLabel: t("Remove"), destructive: true }).then((confirmed) => { if (confirmed) void run("feishu-remove", async () => { await remove({ targetKind, targetId, platform: "feishu" }); }); })} />
            </>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("Telegram")} info={t("Create a bot with @BotFather in Telegram, then paste its bot token here.")}>
        <SettingsCard>
          <SettingsInput
            key={`telegram-token:${fieldVersion}:${targetKind}:${targetId}:${telegram?.configured ? "1" : "0"}:${telegram?.account ?? ""}`}
            label={t("Bot token")}
            initialValue={telegramToken}
            placeholder={telegram?.configured ? t("Saved; leave blank to keep") : t("Bot token")}
            secureTextEntry
            onChangeText={setTelegramToken}
          />
          <SettingsInput
            key={`telegram-access:${fieldVersion}:${telegram?.account ?? ""}`}
            label={t("Allowed senders")}
            initialValue={accessText}
            secureTextEntry
            placeholder={telegram?.accessCount ? t("Saved; leave blank to keep") : t("No access by default")}
            hint={t("{{count}} saved. Replace with user IDs or -groupID:userID pairs, separated by commas.", { count: telegram?.accessCount ?? 0 })}
            onChangeText={setAccessText}
          />
          <SettingsRow label={t("Status")} hint={telegram ? statusText(telegram) : t("Not configured")} error={telegram?.conflict ? t("Multiple Telegram bindings. Remove Telegram to clear them before reconnecting.") : telegram?.error ?? null} />
          <SettingsAction label={t("Telegram connection")} hint={t("Uses long polling; no webhook needed.")} actionLabel={busy === "telegram-save" ? t("Saving…") : t("Save")} disabled={!!busy || !!telegram?.conflict || (!telegram?.configured && !telegramToken.trim())} onPress={() => void saveTelegram()} />
          {telegram?.configured ? (
            <>
              <SettingsAction label={t("Test connection")} actionLabel={busy === "telegram-test" ? t("Testing…") : t("Test")} disabled={!!busy || !!telegram.conflict} onPress={() => void run("telegram-test", async () => { await test({ targetKind, targetId, platform: "telegram" }); })} />
              <SettingsAction label={t("Remove Telegram")} hint={t("Stops this connection and deletes its secret.")} actionLabel={t("Remove")} disabled={!!busy} onPress={() => void confirmDialog({ title: t("Remove Telegram?"), message: telegram.conflict ? t("Remove all saved Telegram connections and their access lists?") : t("Stops this connection and deletes its saved secret."), confirmLabel: t("Remove"), destructive: true }).then((confirmed) => { if (confirmed) void run("telegram-remove", async () => { await remove({ targetKind, targetId, platform: "telegram" }); setTelegramToken(""); setAccessText(""); setFieldVersion((version) => version + 1); }); })} />
            </>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("Topics")} info={targetKind === "global" ? t("In WeCom, Feishu, or Telegram, send /chats to pick a room or /bots to pick a bot, then /topics to list its topics; reply 1, 2, 3 or send /topic 2 to switch.") : room ? t("In WeCom, Feishu, or Telegram, send /topics to list this room's topics, then reply 1, 2, 3 or send /topic 2 to switch.") : t("In WeCom, Feishu, or Telegram, send /topics to list this bot's private chats, then reply 1, 2, 3 or send /topic 2 to switch.")}>
        <SettingsCard>
          <SettingsRow label="/chats" hint={t("List group chats (rooms).")} />
          <SettingsRow label="/bots" hint={t("List bots.")} />
          <SettingsRow label={t("/chats 2 or /bots 2")} hint={t("Select a room or bot, then use /topics.")} />
          <SettingsRow label="/topics" hint={t("List all topics in the selected room or bot.")} />
          <SettingsRow label="/topic 2" hint={t("Switch to the second topic in the list.")} />
          <SettingsRow label="/current" hint={t("Show the selected scope and topic.")} />
          {room ? null : <SettingsRow label="/new" hint={t("After /bots, start a new private chat on the next message.")} />}
        </SettingsCard>
      </SettingsSection>

    </>
  );
}
