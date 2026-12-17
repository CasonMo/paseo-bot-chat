import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { View } from "react-native";
import type { Bot, GroupChat } from "../shared/bot";
import { groupAvatarColumns } from "../shared/group-avatar";
import { Avatar } from "./Avatar";

type Colors = PluginTheme["colors"];

/** A room's mark: its members' avatars in a grid of at most 3×3. */
export function GroupChatAvatar({ colors, groupChat, bots, size, borderColor = colors.border }: { colors: Colors; groupChat: Pick<GroupChat, "members">; bots: readonly Bot[]; size: number; borderColor?: string }) {
  const members = groupChat.members.flatMap((member) => {
    const bot = bots.find((entry) => entry.id === member.botId);
    return bot ? [bot] : [];
  }).slice(0, 9);
  const frame = { width: size, height: size, borderRadius: Math.round(size * 0.3), backgroundColor: colors.surface1, borderWidth: 1, borderColor, overflow: "hidden" as const };
  if (members.length === 0) {
    return <View style={[frame, { alignItems: "center", justifyContent: "center" }]}><Icon name="MessagesSquare" size={Math.round(size * 0.45)} color={colors.accent} /></View>;
  }
  const columns = groupAvatarColumns(members.length);
  const padding = Math.max(1, Math.round(size * 0.06));
  const gap = Math.max(1, Math.round(size * 0.04));
  // The 1px frame is part of the box, so subtract it before sizing the cells or
  // the second column wraps underneath.
  const inner = size - 2 - padding * 2;
  const cell = Math.max(1, Math.floor((inner - gap * (columns - 1)) / columns));
  return (
    <View style={[frame, { padding, flexDirection: "row", flexWrap: "wrap", alignContent: "flex-start", gap }]}>
      {members.map((bot) => <Avatar key={bot.id} avatar={bot.avatar} size={cell} variant="chat" />)}
    </View>
  );
}
