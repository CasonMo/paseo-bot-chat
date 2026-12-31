import type { PluginTheme } from "@getpaseo/plugin";
import { Modal, SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { bookmarkKey, setMessageBookmark, type MessageBookmark } from "../../shared/bookmarks";
import { errorText } from "../native";
import { useBotSettings } from "../useBotSettings";
import { Button } from "../panel/controls";
import { t } from "../i18n";

type Colors = PluginTheme["colors"];

export function useMessageBookmarks(botId: string, hostId: string, chatId: string | null) {
  const { settings, commit } = useBotSettings();
  const toast = useToast();
  const pending = useRef(new Set<string>());
  const entries = settings.status === "ready" ? settings.values.bookmarks : undefined;
  const bookmarks = useMemo(() => (entries ?? []).filter((entry) => entry.botId === botId && entry.hostId === hostId), [entries, botId, hostId]);
  const savedRows = useMemo(() => new Set(bookmarks.filter((entry) => entry.chatId === chatId).map((entry) => entry.rowKey)), [bookmarks, chatId]);
  const change = async (bookmark: MessageBookmark, saved: boolean) => {
    const key = bookmarkKey(bookmark);
    if (pending.current.has(key)) return;
    pending.current.add(key);
    try {
      const ok = await commit((values) => ({ ...values, bookmarks: setMessageBookmark(values.bookmarks ?? [], bookmark, saved) }));
      if (ok) toast.show(saved ? t("Message saved") : t("Bookmark removed"), { variant: "success" });
    } catch (error) { toast.error(errorText(error)); }
    finally { pending.current.delete(key); }
  };
  return { bookmarks, savedRows, ready: settings.status === "ready", change };
}

export function BookmarksSheet({ colors, botName, bookmarks, onOpen, onRemove, onClose }: { colors: Colors; botName: string; bookmarks: readonly MessageBookmark[]; onOpen(bookmark: MessageBookmark): void; onRemove(bookmark: MessageBookmark): void; onClose(): void }) {
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(50);
  useEffect(() => setLimit(50), [query]);
  const search = query.trim().toLocaleLowerCase();
  const shown = bookmarks.filter((entry) => !search || `${entry.chatTitle} ${entry.role === "user" ? t("You") : botName}`.toLocaleLowerCase().includes(search));
  return <Modal title={t("Saved messages · {{name}}", { name: botName })} open onOpenChange={(open) => !open && onClose()}>
    <Modal.Content>
      <SettingsSection title={t("Saved messages")} info={t("Bookmarks open the original message in its chat. They sync with this host and stay out of bot and team exports.")}>
        <SettingsCard>
          {bookmarks.length ? <SettingsInput label={t("Find saved chats")} initialValue={query} onChangeText={setQuery} placeholder={t("Chat title or author")} /> : null}
          {!shown.length ? <SettingsRow label={search ? t("No matches") : t("No saved messages")} hint={search ? t("No saved messages match this search.") : t("Use the bookmark icon beneath a message to save it here.")} /> : null}
          {shown.slice(0, limit).map((entry) => <SettingsRow
            key={bookmarkKey(entry)}
            label={entry.chatTitle || t("Untitled chat")}
            hint={t("{{author}} · {{time}}", { author: entry.role === "user" ? t("Your message") : t("{{name}}’s reply", { name: botName }), time: entry.messageAt ? new Date(entry.messageAt).toLocaleString() : t("Message {{number}}", { number: entry.rowKey.slice(1) }) })}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Button colors={colors} variant="ghost" size="xs" label={t("Open")} onPress={() => onOpen(entry)} />
              <Button colors={colors} variant="ghost" size="xs" label={t("Remove")} onPress={() => onRemove(entry)} />
            </View>
          </SettingsRow>)}
          {shown.length > limit ? <SettingsAction label={t("{{count}} more saved messages", { count: shown.length - limit })} actionLabel={t("Show more")} onPress={() => setLimit((value) => value + 50)} /> : null}
        </SettingsCard>
      </SettingsSection>
    </Modal.Content>
  </Modal>;
}
