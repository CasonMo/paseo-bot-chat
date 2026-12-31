import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, ScrollView, SettingsRow } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { SearchField, useCompact } from "./controls";
import { nativeTokens, useHover } from "../native";
import { ui } from "../typography";
import { t } from "../i18n";

type Colors = PluginTheme["colors"];

/** A model picker with a fixed search field and an independently scrolling list. */
export function ModelSelect({
  colors,
  label,
  hint,
  value,
  options,
  onValueChange,
  disabled,
}: {
  colors: Colors;
  label: string;
  hint?: string;
  value: string;
  options: readonly { label: string; value: string }[];
  onValueChange(value: string): void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const compact = useCompact();
  const { hovered, hoverProps } = useHover();
  const current = options.find((option) => option.value === value)?.label ?? (value || t("Default"));
  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return needle ? options.filter((option) => `${option.label} ${option.value}`.toLocaleLowerCase().includes(needle)) : options;
  }, [options, query]);
  const choose = (next: string) => {
    onValueChange(next);
    setOpen(false);
    setQuery("");
  };

  return (
    <>
      <SettingsRow label={label} hint={hint}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={label}
          disabled={disabled}
          onPress={() => setOpen(true)}
          {...hoverProps}
          style={{
            minHeight: compact ? 44 : 32,
            minWidth: 0,
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "flex-end",
            gap: 8,
            paddingHorizontal: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: hovered ? nativeTokens(colors).borderAccent : colors.border,
            backgroundColor: hovered ? colors.surface2 : colors.surface1,
            opacity: disabled ? 0.5 : 1,
          }}
        >
          <Text numberOfLines={1} style={{ minWidth: 0, flexShrink: 1, fontSize: ui(14), color: colors.foreground }}>{current}</Text>
          <Icon name="ChevronDown" size={14} color={colors.foregroundMuted} />
        </Pressable>
      </SettingsRow>
      <Modal title={t("Choose model")} open={open} onOpenChange={(next) => { setOpen(next); if (!next) setQuery(""); }}>
        <Modal.Content contentContainerStyle={{ gap: 12 }}>
          <SearchField colors={colors} value={query} onChangeText={setQuery} placeholder={t("Search models")} />
          <ScrollView style={{ maxHeight: 420 }} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator>
            {filtered.length ? filtered.map((option) => (
              <Pressable
                key={option.value}
                accessibilityRole="button"
                accessibilityState={{ selected: option.value === value }}
                onPress={() => choose(option.value)}
                style={({ pressed }) => ({
                  minHeight: compact ? 44 : 40,
                  paddingHorizontal: 12,
                  paddingVertical: 8,
                  borderRadius: 8,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  backgroundColor: pressed ? colors.surface2 : "transparent",
                })}
              >
                <View style={{ minWidth: 0, flex: 1 }}>
                  <Text numberOfLines={1} style={{ fontSize: ui(14), color: colors.foreground }}>{option.label}</Text>
                  {option.value && option.value !== option.label ? <Text numberOfLines={1} style={{ fontSize: ui(11), color: colors.foregroundMuted }}>{option.value}</Text> : null}
                </View>
                {option.value === value ? <Icon name="Check" size={14} color={colors.accent} /> : null}
              </Pressable>
            )) : <Text style={{ padding: 12, fontSize: ui(14), color: colors.foregroundMuted }}>{t("No matching models")}</Text>}
          </ScrollView>
        </Modal.Content>
      </Modal>
    </>
  );
}
