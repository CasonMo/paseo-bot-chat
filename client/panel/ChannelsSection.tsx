import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSelect, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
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
import { confirmDialog, errorText } from "../native";
import { t } from "../i18n";

type Colors = PluginTheme["colors"];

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
          <SettingsRow label="/chats 2 或 /bots 2" hint={t("Select a room or bot, then use /topics.")} />
          <SettingsRow label="/topics" hint={t("List all topics in the selected room or bot.")} />
          <SettingsRow label="/topic 2" hint={t("Switch to the second topic in the list.")} />
          <SettingsRow label="/current" hint={t("Show the selected scope and topic.")} />
          {room ? null : <SettingsRow label="/new" hint={t("After /bots, start a new private chat on the next message.")} />}
        </SettingsCard>
      </SettingsSection>

      {error ? (
        <SettingsSection title={t("Error")}>
          <SettingsCard>
            <SettingsRow label={t("Couldn't update the connection")} error={error} />
          </SettingsCard>
        </SettingsSection>
      ) : null}
    </>
  );
}
