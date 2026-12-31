import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Modal, SettingsAction, SettingsCard, SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { formatPairs, joinArgs, MCP_NAME, RESERVED_MCP_NAMES, parseMcpJson, parsePairs, splitArgs, type BotMcpServer, type LibraryMcpServer, type McpServerConfig } from "../../shared/bot";
import { PASEO_MCP_NAME } from "../../shared/paseo-tools";
import { mcpSourcesRpc } from "../../shared/rpc";
import { Button, FormTextArea, InputField, SheetFooter, TextAreaField } from "../panel/controls";
import { ui } from "../typography";
import { t } from "../i18n";
import { confirmDialog } from "../native";

type Colors = PluginTheme["colors"];

/** The editable part of a library MCP server. */
export type McpDraft = Pick<LibraryMcpServer, "name" | "description" | "config">;

export const BLANK_SERVER: McpDraft = { name: "", description: "", config: { type: "stdio", command: "", args: [], env: {} } };

const URL_PATTERN = /^https?:\/\/\S+$/i;

interface ServerSheetProps {
  colors: Colors;
  initial: McpDraft;
  isNew: boolean;
  /** Names of the library's other servers; a server name must be unique. */
  otherNames: string[];
  onClose(): void;
  onSave(server: McpDraft): void;
}

/** Adds or edits one MCP server: name, how to start or reach it, and its env vars or headers. */
export function ServerSheet({ colors, initial, isNew, otherNames, onClose, onSave }: ServerSheetProps) {
  const [server, setServer] = useState<McpDraft>(() => JSON.parse(JSON.stringify(initial)) as McpDraft);
  const { config } = server;
  const [pairsText, setPairsText] = useState(() => formatPairs(config.type === "stdio" ? config.env : config.headers));
  const setConfig = (next: McpServerConfig) => setServer({ ...server, config: next });
  const setType = (type: McpServerConfig["type"]) => {
    if (type === config.type) return;
    const next: McpServerConfig =
      type === "stdio" ? { type, command: "", args: [], env: {} } : { type, url: config.type === "stdio" ? "" : config.url, headers: config.type === "stdio" ? {} : config.headers, ...(config.type !== "stdio" && config.oauth !== undefined ? { oauth: config.oauth } : {}) };
    setConfig(next);
    setPairsText(formatPairs(next.type === "stdio" ? next.env : next.headers));
  };

  const name = server.name.trim();
  const nameError = !name
    ? null
    : !MCP_NAME.test(name)
      ? t("Use letters, numbers, dashes and underscores")
      : RESERVED_MCP_NAMES.includes(name)
        ? t("\"{{name}}\" is taken by {{owner}}", { name, owner: name === PASEO_MCP_NAME ? t("Paseo's own tools") : t("connected apps") })
        : otherNames.includes(name)
          ? t("\"{{name}}\" is already in the library", { name })
          : null;
  const urlError = config.type !== "stdio" && config.url.trim() && !URL_PATTERN.test(config.url.trim()) ? t("Use an http:// or https:// URL") : null;
  const complete = !!name && (config.type === "stdio" ? !!config.command.trim() : !!config.url.trim());
  const canSave = complete && !nameError && !urlError;
  const dirty = JSON.stringify(server) !== JSON.stringify(initial) || pairsText !== formatPairs(initial.config.type === "stdio" ? initial.config.env : initial.config.headers);
  const close = async () => {
    if (dirty && !(await confirmDialog({ title: t("Discard changes"), message: t("Discard your changes to {{name}}?", { name: name || t("New MCP server") }), confirmLabel: t("Discard"), destructive: true }))) return;
    onClose();
  };

  return (
    <Modal title={isNew ? t("New MCP server") : t("Edit MCP server")} open onOpenChange={(open) => !open && void close()}>
      <Modal.Content contentContainerStyle={{ gap: 0 }}>
        <View style={{ marginBottom: 24 }}>
          <SettingsCard>
            <InputField colors={colors} label={t("Name")} hint={t("Agents see its tools as name/tool")} error={nameError} initialValue={server.name} placeholder="gmail" onChangeText={(text) => setServer({ ...server, name: text })} />
            <InputField colors={colors} label={t("Description")} initialValue={server.description} placeholder={t("What it's for")} onChangeText={(description) => setServer({ ...server, description })} />
            <SettingsSelect
              label={t("Transport")}
              value={config.type}
              options={[
                { label: t("Local command (stdio)"), value: "stdio" },
                { label: t("Streamable HTTP"), value: "http" },
                { label: "SSE", value: "sse" },
              ]}
              onValueChange={setType}
            />
            {config.type === "stdio" ? (
              <InputField colors={colors} key="command" label={t("Command")} monospace autoCapitalize="none" autoCorrect={false} initialValue={config.command} placeholder="npx" onChangeText={(command) => setConfig({ ...config, command })} />
            ) : (
              <InputField colors={colors} key={`url-${config.type}`} label="URL" error={urlError} initialValue={config.url} placeholder="https://example.com/mcp" onChangeText={(url) => setConfig({ ...config, url: url.trim() })} />
            )}
            {config.type !== "stdio" ? <SettingsSelect
              label={t("Authentication")}
              value={config.oauth ? "oauth" : "headers"}
              options={[{ label: t("Headers or no authentication"), value: "headers" }, { label: t("OAuth sign-in"), value: "oauth" }]}
              hint={config.oauth ? t("Save this server, then connect your account. OAuth credentials stay on the host.") : t("Add any required authentication in Headers below.")}
              onValueChange={(value) => setConfig({ ...config, oauth: value === "oauth" })}
            /> : null}
            {config.type === "stdio" ? (
              <InputField colors={colors}
                key="args"
                label={t("Arguments")}
                monospace
                autoCapitalize="none"
                autoCorrect={false}
                hint={t("Separated by spaces. Quote arguments that contain spaces.")}
                initialValue={joinArgs(config.args)}
                placeholder="-y @modelcontextprotocol/server-memory"
                onChangeText={(text) => setConfig({ ...config, args: splitArgs(text) })}
              />
            ) : null}
            <TextAreaField
              key={config.type === "stdio" ? "env" : "headers"}
              colors={colors}
              monospace
              label={config.type === "stdio" ? t("Environment") : t("Headers")}
              hint={config.type !== "stdio" && config.oauth ? t("Optional additional headers, one KEY=value per line. OAuth supplies Authorization.") : t("KEY=value, one per line")}
              value={pairsText}
              onChangeText={(text) => {
                setPairsText(text);
                const pairs = parsePairs(text);
                setConfig(config.type === "stdio" ? { ...config, env: pairs } : { ...config, headers: pairs });
              }}
              autoCapitalize="none"
              autoCorrect={false}
              minHeight={72}
              placeholder={config.type === "stdio" ? "API_KEY=..." : "Authorization=Bearer ..."}
            />
          </SettingsCard>
        </View>
        {!canSave ? <Text style={{ fontSize: ui(12), color: colors.foregroundMuted, marginBottom: 8 }}>{t("Add a name and a command or URL to save.")}</Text> : null}
        <SheetFooter>
          <Button colors={colors} size="md" label={t("Cancel")} onPress={() => void close()} style={{ flex: 1 }} />
          <Button
            colors={colors}
            size="md"
            variant="default"
            label={isNew ? t("Add server") : t("Save changes")}
            disabled={!canSave}
            onPress={() => onSave({ ...server, name, description: server.description.trim() })}
            style={{ flex: 1 }}
          />
        </SheetFooter>
      </Modal.Content>
    </Modal>
  );
}

/**
 * Adds servers from an `{"mcpServers": {...}}` block: pasted, or read from
 * Claude Code, Claude Desktop or Cursor on this computer. They arrive off.
 */
export function ImportSheet({ colors, onClose, onImport }: { colors: Colors; onClose(): void; onImport(servers: BotMcpServer[]): void }) {
  const [json, setJson] = useState("");
  const [error, setError] = useState<string | null>(null);
  const readSources = useRpc(mcpSourcesRpc);
  const sources = useQuery({ queryKey: ["paseo-bot-chat", "mcp-sources"], queryFn: () => readSources({}) });
  return (
    <Modal title={t("Import MCP servers")} open onOpenChange={(open) => !open && onClose()}>
      <Modal.Content contentContainerStyle={{ gap: 0 }}>
        {sources.data?.sources.length ? (
          <SettingsSection title={t("On this computer")} info={t("Servers other apps have set up here. Pick one to review its JSON before adding.")}>
            <SettingsCard>
              {sources.data.sources.map((source) => (
                <SettingsAction
                  key={source.label}
                  label={source.label}
                  hint={t(source.count === 1 ? "1 server" : "{{count}} servers", { count: source.count })}
                  actionLabel={t("Use")}
                  onPress={() => {
                    setJson(source.json);
                    setError(null);
                  }}
                />
              ))}
            </SettingsCard>
          </SettingsSection>
        ) : null}
        <SettingsSection title="JSON" info={t('Paste {"mcpServers": {...}} from Claude Code, Cursor or a .mcp.json file. Servers arrive switched off until a test connects to them; a name that is already taken gets a number added.')}>
          <FormTextArea
            colors={colors}
            monospace
            accessibilityLabel={t("MCP JSON")}
            value={json}
            onChangeText={(text) => {
              setJson(text);
              setError(null);
            }}
            autoCapitalize="none"
            autoCorrect={false}
            minHeight={160}
            placeholder='{"mcpServers": {"fetch": {"command": "uvx", "args": ["mcp-server-fetch"]}}}'
          />
          {error ? (
            <Text accessibilityRole="alert" style={{ fontSize: ui(12), color: colors.statusDanger, marginLeft: 4 }}>
              {error}
            </Text>
          ) : null}
        </SettingsSection>
        <SheetFooter>
          <Button colors={colors} size="md" label={t("Cancel")} onPress={onClose} style={{ flex: 1 }} />
          <Button
            colors={colors}
            size="md"
            variant="default"
            label={t("Add servers")}
            disabled={!json.trim()}
            onPress={() => {
              try {
                onImport(parseMcpJson(json));
              } catch (caught) {
                setError((caught instanceof Error ? caught.message : String(caught)).replace(/\.$/, ""));
              }
            }}
            style={{ flex: 1 }}
          />
        </SheetFooter>
      </Modal.Content>
    </Modal>
  );
}
