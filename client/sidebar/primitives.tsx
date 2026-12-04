import { Icon } from "@getpaseo/plugin/client/ui";
import type { RefObject } from "react";
import { Pressable, Text, View } from "react-native";
import { nativeTokens, useHover, withAlpha, type NativeTokens } from "../native";
import { t } from "../i18n";
import { ui } from "../typography";
import { tooltip } from "../ui/Tooltip";
import type { Colors } from "./types";

export function UnreadCount({ colors, count }: { colors: Colors; count: number }) {
  if (count <= 0) return null;
  const tokens = nativeTokens(colors);
  return (
    <View accessibilityLabel={t("{{count}} unread", { count })} style={{ minWidth: 18, height: 18, paddingHorizontal: 5, borderRadius: 9, alignItems: "center", justifyContent: "center", backgroundColor: withAlpha(tokens.statusDotSuccess, 0.14) }}>
      <Text style={{ fontSize: ui(10), fontWeight: "600", color: tokens.statusDotSuccess }}>{count > 99 ? "99+" : count}</Text>
    </View>
  );
}

export function RunningDot({ tokens }: { tokens: NativeTokens }) {
  return <View accessibilityLabel={t("Working")} style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: tokens.statusDotRunning }} />;
}

/**
 * Kebab triggers. Chat rows use Paseo's workspace trigger (padding 2, radius 4, pulled
 * onto the rail with marginRight -7); bot rows use the 24pt project kebab (`box`).
 */
export function KebabButton({ colors, buttonRef, label, box, onPress }: { colors: Colors; buttonRef: RefObject<View | null>; label: string; box?: boolean; onPress(): void }) {
  const { hovered, hoverProps } = useHover();
  return (
    <Pressable
      ref={buttonRef}
      accessibilityRole="button"
      accessibilityLabel={label}
      {...tooltip(label, "bottom")}
      hitSlop={8}
      onPress={onPress}
      {...hoverProps}
      style={
        box
          ? { width: 24, height: 24, borderRadius: 6, alignItems: "center", justifyContent: "center", flexShrink: 0, backgroundColor: hovered ? colors.surface2 : "transparent" }
          : { padding: 2, borderRadius: 4, marginLeft: 2, marginRight: -7, backgroundColor: hovered ? colors.surface2 : "transparent" }
      }
    >
      <Icon name="MoreVertical" size={14} color={hovered ? colors.foreground : colors.foregroundMuted} />
    </Pressable>
  );
}

