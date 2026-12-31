import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { ActivityIndicator, Platform, Pressable, Text, View, type LayoutRectangle } from "react-native";
import { nativeTokens, useHover } from "../native";
import { ui } from "../typography";
import { t } from "../i18n";

// Paseo's DropdownMenu (components/ui/menu): an anchored popover on desktop and a
// bottom sheet on compact. Plugins get no menu component inside a surface, so this
// reproduces its geometry: rows 28 high (40 on compact), inset 4 with 8 padding and
// radius 6, a 16pt leading slot with a 14pt icon, 14pt labels on an 18 line, a
// surface1 card with a borderAccent frame, radius 8 and shadow md.

type Colors = PluginTheme["colors"];

export type MenuEntry =
  | {
      kind?: "item";
      label: string;
      icon?: string;
      /** Replaces the icon, e.g. a team's logo. */
      leading?: ReactNode;
      /** The current choice in a switcher; gets Paseo's trailing check. */
      selected?: boolean;
      destructive?: boolean;
      disabled?: boolean;
      /** Shown on the right, e.g. a shortcut or current value. */
      trailing?: string;
      onSelect(): void | Promise<void>;
      /** Label while `onSelect` is running, e.g. "Archiving...". Keeps the menu open until it finishes. */
      pendingLabel?: string;
    }
  | { kind: "separator" };

export interface MenuSpec {
  /** Window coordinates of the trigger, or of the pointer for context menus. */
  anchor: LayoutRectangle;
  align?: "start" | "end";
  /** Native widths: 220 for project menus, 260 for workspace menus. */
  width?: number;
  /** Sheet title on compact, e.g. "Bot actions". */
  title: string;
  entries: MenuEntry[];
}

interface MenuApi {
  open(spec: MenuSpec): void;
  close(): void;
}

const MenuContext = createContext<MenuApi>({ open: () => {}, close: () => {} });

export function useMenu(): MenuApi {
  return useContext(MenuContext);
}

/** Window rectangle of a view, for anchoring a menu to it. */
export function measureAnchor(ref: RefObject<View | null>): Promise<LayoutRectangle | null> {
  return new Promise((resolve) => {
    const node = ref.current;
    if (!node) return resolve(null);
    node.measureInWindow((x, y, width, height) => resolve({ x, y, width, height }));
  });
}

/** Props for a Pressable that opens a context menu on right-click (web and desktop only, like Paseo). */
export function contextMenuProps(onOpen: (anchor: LayoutRectangle) => void): object {
  if (Platform.OS !== "web") return {};
  return {
    onContextMenu: (event: { preventDefault?: () => void; nativeEvent: { clientX?: number; clientY?: number; pageX?: number; pageY?: number } }) => {
      event.preventDefault?.();
      const x = event.nativeEvent.clientX ?? event.nativeEvent.pageX ?? 0;
      const y = event.nativeEvent.clientY ?? event.nativeEvent.pageY ?? 0;
      onOpen({ x, y, width: 0, height: 0 });
    },
  };
}

// This plugin typechecks without the DOM library. Declare only what this module uses.
const dom = globalThis as unknown as {
  addEventListener?: (type: "keydown", listener: (event: { key: string; stopPropagation(): void; preventDefault?(): void }) => void, capture?: boolean) => void;
  removeEventListener?: (type: "keydown", listener: (event: { key: string; stopPropagation(): void }) => void, capture?: boolean) => void;
};

function selectable(entry: MenuEntry): entry is Exclude<MenuEntry, { kind: "separator" }> {
  return entry.kind !== "separator" && !entry.disabled;
}

/** The first row the keyboard can land on (separators and disabled rows are skipped). */
export function firstMenuEntry(entries: MenuEntry[]): number {
  const index = entries.findIndex(selectable);
  return index < 0 ? 0 : index;
}

/** Moves the keyboard highlight one selectable row forward or backward, wrapping around. */
export function stepMenuEntry(entries: MenuEntry[], from: number, delta: number): number {
  for (let step = 1; step <= entries.length; step++) {
    const index = ((from + delta * step) % entries.length + entries.length) % entries.length;
    if (selectable(entries[index]!)) return index;
  }
  return from;
}

/** Runs a row's action; one with a pendingLabel keeps the menu open until its promise settles. */
export function runMenuEntry(entry: Exclude<MenuEntry, { kind: "separator" }>, onPending: (pending: boolean) => void, onClose: () => void): void {
  const result = entry.onSelect();
  if (entry.pendingLabel && result && typeof (result as Promise<void>).then === "function") {
    onPending(true);
    void (result as Promise<void>).finally(() => {
      onPending(false);
      onClose();
    });
  } else onClose();
}

export function MenuProvider({ colors, compact, children }: { colors: Colors; compact: boolean; children: ReactNode }) {
  const [spec, setSpec] = useState<MenuSpec | null>(null);
  const [origin, setOrigin] = useState<LayoutRectangle>({ x: 0, y: 0, width: 0, height: 0 });
  const root = useRef<View>(null);
  const close = useCallback(() => setSpec(null), []);
  const open = useCallback((next: MenuSpec) => {
    if (compact) {
      setSpec(next);
      return;
    }
    void measureAnchor(root).then((rect) => {
      if (rect) setOrigin(rect);
      setSpec(next);
    });
  }, [compact]);
  const api = useMemo(() => ({ open, close }), [open, close]);

  useEffect(() => {
    if (!spec || Platform.OS !== "web" || !dom.addEventListener) return;
    // Capture phase: Paseo's own shortcut handling would otherwise swallow Escape first.
    const onKey = (event: { key: string; stopPropagation(): void }) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      close();
    };
    dom.addEventListener("keydown", onKey, true);
    return () => dom.removeEventListener?.("keydown", onKey, true);
  }, [spec, close]);

  return (
    <MenuContext.Provider value={api}>
      <View ref={root} collapsable={false} style={{ flex: 1 }}>
        {children}
        {spec && !compact ? <Popover colors={colors} spec={spec} origin={origin} onClose={close} /> : null}
      </View>
      {spec && compact ? (
        <Modal title={spec.title} open onOpenChange={(value) => !value && close()}>
          <Modal.Content contentContainerStyle={{ padding: 8, gap: 0 }}>
            <Entries colors={colors} entries={spec.entries} compact onClose={close} />
          </Modal.Content>
        </Modal>
      ) : null}
    </MenuContext.Provider>
  );
}

function Popover({ colors, spec, origin, onClose }: { colors: Colors; spec: MenuSpec; origin: LayoutRectangle; onClose(): void }) {
  const tokens = nativeTokens(colors);
  const [height, setHeight] = useState(0);
  const [active, setActive] = useState(() => firstMenuEntry(spec.entries));
  const [pendingIndex, setPendingIndex] = useState<number | null>(null);
  useEffect(() => setActive(firstMenuEntry(spec.entries)), [spec]);
  useEffect(() => {
    if (Platform.OS !== "web" || !dom.addEventListener) return;
    const onKey = (event: { key: string; stopPropagation(): void; preventDefault?(): void }) => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault?.();
        setActive((current) => stepMenuEntry(spec.entries, current, event.key === "ArrowDown" ? 1 : -1));
        return;
      }
      if (event.key === "Enter") {
        const index = active;
        const entry = spec.entries[index];
        if (entry && selectable(entry)) {
          event.preventDefault?.();
          runMenuEntry(entry, (pending) => setPendingIndex(pending ? index : null), onClose);
        }
      }
    };
    dom.addEventListener("keydown", onKey);
    return () => dom.removeEventListener?.("keydown", onKey);
  }, [spec, active, onClose]);
  const width = spec.width ?? 220;
  const anchor = { ...spec.anchor, x: spec.anchor.x - origin.x, y: spec.anchor.y - origin.y };
  const rawLeft = spec.align === "end" ? anchor.x + anchor.width - width : anchor.x;
  const left = Math.max(8, Math.min(rawLeft, origin.width - width - 8));
  const below = anchor.y + anchor.height + 4;
  const top = height && below + height > origin.height - 8 ? Math.max(8, anchor.y - height - 4) : below;
  return (
    <View style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 1000 }}>
      <Pressable accessibilityLabel={t("Close menu")} onPress={onClose} style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }} />
      <View
        accessibilityRole="menu"
        onLayout={(event) => setHeight(event.nativeEvent.layout.height)}
        style={{
          position: "absolute",
          top,
          left,
          width,
          opacity: height ? 1 : 0,
          paddingVertical: 4,
          backgroundColor: colors.surface1,
          borderWidth: 1,
          borderColor: tokens.borderAccent,
          borderRadius: 8,
          overflow: "hidden",
          shadowColor: tokens.dark ? "rgba(0, 0, 0, 0.20)" : "rgba(0, 0, 0, 0.04)",
          shadowOffset: { width: 0, height: 4 },
          shadowRadius: tokens.dark ? 8 : 16,
          elevation: 8,
        }}
      >
        <Entries colors={colors} entries={spec.entries} compact={false} activeIndex={active} pendingIndex={pendingIndex} onClose={onClose} />
      </View>
    </View>
  );
}

function Entries({ colors, entries, compact, activeIndex, pendingIndex, onClose }: { colors: Colors; entries: MenuEntry[]; compact: boolean; activeIndex?: number; pendingIndex?: number | null; onClose(): void }) {
  const tokens = nativeTokens(colors);
  return (
    <>
      {entries.map((entry, index) =>
        entry.kind === "separator" ? (
          <View key={`sep-${index}`} style={{ height: 1, marginVertical: 4, backgroundColor: tokens.borderAccent }} />
        ) : (
          <MenuRow key={`${entry.label}-${index}`} colors={colors} entry={entry} compact={compact} active={index === activeIndex} pending={pendingIndex === index} onClose={onClose} />
        ),
      )}
    </>
  );
}

function MenuRow({ colors, entry, compact, active = false, pending: externalPending = false, onClose }: { colors: Colors; entry: Exclude<MenuEntry, { kind: "separator" }>; compact: boolean; active?: boolean; pending?: boolean; onClose(): void }) {
  const { hovered, hoverProps } = useHover();
  const [localPending, setLocalPending] = useState(false);
  const pending = localPending || externalPending;
  const tint = entry.destructive ? colors.statusDanger : colors.foreground;
  const select = () => runMenuEntry(entry, setLocalPending, onClose);
  return (
    <Pressable
      accessibilityRole="menuitem"
      accessibilityLabel={entry.label}
      accessibilityState={{ disabled: !!entry.disabled || pending, selected: entry.selected }}
      disabled={entry.disabled || pending}
      onPress={select}
      {...hoverProps}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: compact ? 40 : 28,
        marginHorizontal: 4,
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderWidth: 1,
        borderColor: "transparent",
        borderRadius: 6,
        backgroundColor: hovered || pressed || active ? colors.surface2 : "transparent",
        opacity: entry.disabled ? 0.5 : 1,
      })}
    >
      {entry.icon || entry.leading || pending ? (
        <View style={{ width: 16, alignItems: "center", justifyContent: "center" }}>
          {pending ? <ActivityIndicator size="small" color={colors.foregroundMuted} /> : (entry.leading ?? <Icon name={entry.icon!} size={14} color={entry.destructive ? colors.statusDanger : colors.foregroundMuted} />)}
        </View>
      ) : null}
      <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: ui(14), lineHeight: 18, color: tint }}>
        {pending && entry.pendingLabel ? entry.pendingLabel : entry.label}
      </Text>
      {entry.trailing ? <Text style={{ marginLeft: "auto", fontSize: ui(12), color: colors.foregroundMuted }}>{entry.trailing}</Text> : null}
      {entry.selected ? (
        <View style={{ marginLeft: "auto", width: 16, alignItems: "center", justifyContent: "center" }}>
          <Icon name="Check" size={16} color={colors.foregroundMuted} />
        </View>
      ) : null}
    </Pressable>
  );
}
