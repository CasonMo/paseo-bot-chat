import { openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import { copyText, SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { mcpOAuthCancelRpc, mcpOAuthDisconnectRpc, mcpOAuthFinishRpc, mcpOAuthStartRpc, mcpOAuthStatusRpc, type McpOAuthStatus } from "../../shared/mcp-oauth";
import { confirmDialog, errorText } from "../native";
import { t } from "../i18n";

interface McpOAuthProps {
  serverId: string;
  /** A new sign-in can enable the server after its tools have been tested. */
  onConnected(newConnection: boolean): void;
  onDisconnected(): void;
}

/** Credentials and authorization codes stay in this mounted form, never in bot settings. */
export function McpOAuth({ serverId, onConnected, onDisconnected }: McpOAuthProps) {
  const getStatus = useRpc(mcpOAuthStatusRpc);
  const start = useRpc(mcpOAuthStartRpc);
  const finish = useRpc(mcpOAuthFinishRpc);
  const cancel = useRpc(mcpOAuthCancelRpc);
  const disconnect = useRpc(mcpOAuthDisconnectRpc);
  const [status, setStatus] = useState<McpOAuthStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [advanced, setAdvanced] = useState(false);
  const [manual, setManual] = useState(false);
  const [clientId, setClientId] = useState<string | undefined>();
  const [clientSecret, setClientSecret] = useState("");
  const [callbackUrl, setCallbackUrl] = useState("");
  const [formRevision, setFormRevision] = useState(0);
  const operation = useRef<object | null>(null);
  const refreshing = useRef<object | null>(null);
  const lifetime = useRef(0);
  const revision = useRef(0);
  const observed = useRef<McpOAuthStatus | null>(null);
  const callbacks = useRef({ onConnected, onDisconnected });
  callbacks.current = { onConnected, onDisconnected };

  const receive = (next: McpOAuthStatus) => {
    const previous = observed.current;
    observed.current = next;
    setStatus(next);
    if (next.connected) setError(null);
    if (next.connected && !previous?.connected) callbacks.current.onConnected(previous !== null);
  };

  const refresh = async () => {
    if (operation.current || refreshing.current) return;
    const own = {};
    refreshing.current = own;
    const scope = lifetime.current, request = revision.current;
    try {
      const next = await getStatus({ serverId });
      if (scope !== lifetime.current || request !== revision.current) return;
      receive(next);
      setStatusError(null);
    } catch (caught) {
      if (scope === lifetime.current && request === revision.current) setStatusError(errorText(caught));
    } finally {
      if (refreshing.current === own) refreshing.current = null;
      if (scope === lifetime.current && request === revision.current) setLoading(false);
    }
  };

  useEffect(() => {
    lifetime.current++;
    operation.current = null;
    refreshing.current = null;
    observed.current = null;
    setStatus(null);
    setLoading(true);
    setBusy(null);
    setError(null);
    setStatusError(null);
    setClientId(undefined);
    setClientSecret("");
    setCallbackUrl("");
    setFormRevision((value) => value + 1);
    void refresh();
    return () => { lifetime.current++; };
  }, [serverId, getStatus]);

  // A closed form does not poll; a completed/canceled/expired login stops polling.
  useEffect(() => {
    if (!status?.login || busy) return;
    const timer = setInterval(() => void refresh(), 2000);
    return () => clearInterval(timer);
  }, [status?.login?.url, busy, getStatus, serverId]);

  const perform = async (name: string, action: () => Promise<McpOAuthStatus>, after?: (next: McpOAuthStatus) => Promise<void> | void) => {
    if (operation.current) return;
    const own = {};
    operation.current = own;
    revision.current++;
    const scope = lifetime.current;
    setBusy(name);
    setError(null);
    setStatusError(null);
    try {
      const next = await action();
      if (scope !== lifetime.current) return;
      receive(next);
      await after?.(next);
    } catch (caught) {
      if (scope === lifetime.current) setError(errorText(caught));
    } finally {
      if (operation.current === own) operation.current = null;
      if (scope === lifetime.current) { setBusy(null); setLoading(false); }
    }
  };

  const begin = () => {
    if (operation.current) return;
    const input = { serverId, ...(clientId !== undefined ? { clientId: clientId.trim() } : {}), ...(clientSecret ? { clientSecret } : {}) };
    // Clear both React state and the native uncontrolled input as soon as it is submitted.
    setClientSecret("");
    setCallbackUrl("");
    setFormRevision((value) => value + 1);
    void perform("start", () => start(input), async (next) => {
      setClientId(undefined);
      if (!next.connected) callbacks.current.onDisconnected();
      if (next.login) await openExternalUrl(next.login.url);
    });
  };
  const disabled = !!busy || loading;
  const login = status?.login;

  return <SettingsSection title="OAuth" info={t("Sign in through your browser. Credentials are stored on this Paseo host, separate from bot settings and exports. Reopen existing OAuth chats after reconnecting. If you change a server from header authentication to OAuth, start a new chat.")}>
    <SettingsCard>
      {loading ? <SettingsRow label={t("Checking sign-in…")} /> : null}
      {status ? <SettingsRow label={t("Account")} hint={login ? t("Waiting for browser approval") : status.connected ? t("Connected") : t("Not connected")} /> : null}
      {error || statusError || status?.error ? <SettingsRow label={t("Sign-in problem")} error={error ?? statusError ?? status?.error} /> : null}
      {!status && !loading ? <SettingsAction label={t("Check sign-in status")} actionLabel={t("Retry")} disabled={!!busy} onPress={() => void refresh()} /> : null}
      {login ? <>
        <SettingsRow label={t("Complete sign-in in your browser")} hint={t("This sign-in expires at {{time}}.", { time: new Date(login.expiresAt).toLocaleTimeString() })} />
        <SettingsAction label={t("Continue sign-in")} actionLabel={t("Open browser")} disabled={disabled} onPress={() => { setError(null); void openExternalUrl(login.url).catch((caught) => setError(errorText(caught))); }} />
        <SettingsAction label={t("Cancel sign-in")} actionLabel={busy === "cancel" ? t("Canceling…") : t("Cancel")} disabled={disabled} onPress={() => void perform("cancel", () => cancel({ serverId }), () => { setCallbackUrl(""); setFormRevision((value) => value + 1); })} />
        <SettingsAction label={t("Signing in from another device?")} hint={t("Use this if the browser cannot reach the callback on your Paseo host.")} actionLabel={manual ? t("Hide") : t("Show")} disabled={disabled} onPress={() => setManual((value) => !value)} />
        {manual ? <>
          <SettingsRow label={t("Copy the full callback URL")} hint={t("After approving access, your browser may show an unreachable local page. Copy its entire address, including every query parameter, and paste it below. A code by itself cannot complete sign-in.")} />
          <SettingsInput key={`callback-${formRevision}`} label={t("Callback URL")} initialValue={callbackUrl} placeholder="http://127.0.0.1:…/callback?code=…&state=…" disabled={disabled} onChangeText={setCallbackUrl} />
          <SettingsAction label={t("Finish sign-in")} actionLabel={busy === "finish" ? t("Finishing…") : t("Finish")} disabled={disabled || !callbackUrl.trim()} onPress={() => void perform("finish", () => finish({ serverId, callbackUrl: callbackUrl.trim() }), () => { setCallbackUrl(""); setFormRevision((value) => value + 1); })} />
        </> : null}
      </> : <>
        <SettingsAction label={status?.connected ? t("Reconnect account") : t("Connect account")} actionLabel={busy === "start" ? t("Opening…") : status?.connected ? t("Reconnect") : t("Connect")} disabled={disabled || !status} onPress={begin} />
        {status?.connected || status?.clientId ? <SettingsAction label={t("Disconnect account")} hint={t("Removes this server's saved credentials from the host.")} actionLabel={busy === "disconnect" ? t("Disconnecting…") : t("Disconnect")} disabled={disabled} onPress={() => void confirmDialog({ title: t("Disconnect account?"), message: t("Removes this server's saved credentials from the host."), confirmLabel: t("Disconnect"), cancelLabel: t("Cancel"), destructive: true }).then((confirmed) => { if (confirmed) void perform("disconnect", () => disconnect({ serverId }), () => { callbacks.current.onDisconnected(); setClientId(undefined); setClientSecret(""); setFormRevision((value) => value + 1); }); })} /> : null}
        <SettingsAction label={t("Client registration")} hint={t("Most servers register automatically. Configure a client only if the server requires one.")} actionLabel={advanced ? t("Hide") : t("Configure")} disabled={disabled || !status} onPress={() => setAdvanced((value) => !value)} />
        {advanced ? <>
          <SettingsInput key={`client-${status?.clientId ?? ""}`} label={t("Client ID")} initialValue={clientId ?? status?.clientId ?? ""} placeholder={t("Automatic registration")} hint={t("Leave empty for discovery and automatic registration. An HTTPS URL can identify client metadata.")} disabled={disabled} onChangeText={setClientId} />
          <SettingsInput key={`secret-${formRevision}`} label={t("Client secret")} initialValue="" secureTextEntry placeholder={status?.hasClientSecret ? t("Saved on host") : t("Optional")} hint={status?.hasClientSecret ? t("Leave blank to keep the saved secret for the same client ID.") : t("Only needed for a confidential client. Sent directly to the host when connecting.")} disabled={disabled} onChangeText={setClientSecret} />
          <SettingsAction label={t("Redirect URI")} hint={status?.redirectUrl || t("Loading…")} actionLabel={t("Copy")} disabled={disabled || !status?.redirectUrl} onPress={() => void copyText(status!.redirectUrl).catch((caught) => setError(errorText(caught)))} />
        </> : null}
      </>}
    </SettingsCard>
  </SettingsSection>;
}
