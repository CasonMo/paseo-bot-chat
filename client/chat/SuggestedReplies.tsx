import type { PluginTheme } from "@getpaseo/plugin";
import { useSubscription } from "@getpaseo/plugin/client";
import { memo, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import {
  RecommendationSuggestionSchema,
  recommendationWatchRpc,
  type RecommendationSuggestion,
  type RecommendationWatchEvent,
  type RecommendationWatchScope,
} from "../../shared/recommendations";
import { t } from "../i18n";
import { ui } from "../typography";
import type { RecommendationSelectResult, RecommendationSlotStore, RecommendationTurn } from "./recommendations";

interface SuggestedRepliesProps {
  colors: PluginTheme["colors"];
  compact: boolean;
  hostKey: string;
  scope: RecommendationWatchScope | null;
  currentTurn: RecommendationTurn | null;
  visible: boolean;
  disabled?: boolean;
  onSelect(text: string): RecommendationSelectResult;
}

interface SubscribedProps extends SuggestedRepliesProps {
  scope: RecommendationWatchScope;
}

function SubscribedSuggestedReplies({ colors, compact, hostKey, scope, currentTurn, visible, disabled = false, onSelect }: SubscribedProps) {
  const scopeKey = `${hostKey}:${JSON.stringify(scope)}`;
  const [state, setState] = useState<{ scopeKey: string; suggestion: RecommendationSuggestion | null }>(() => ({ scopeKey, suggestion: null }));
  const [expiredId, setExpiredId] = useState<string | null>(null);
  const [used, setUsed] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const usedRef = useRef<string | null>(null);
  const pendingRef = useRef<string | null>(null);
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const liveRef = useRef<{ id: string | null; expiresAt: number; mounted: boolean }>({ id: null, expiresAt: 0, mounted: true });

  const onEvent = useCallback((event: RecommendationWatchEvent) => {
    if (!event || typeof event !== "object") return;
    if (!event.enabled || !event.suggestion) {
      setState((current) => current.scopeKey === scopeKey && current.suggestion === null ? current : { scopeKey, suggestion: null });
      return;
    }
    const parsed = RecommendationSuggestionSchema.safeParse(event.suggestion);
    if (!parsed.success) return;
    setState((current) => {
      if (current.scopeKey === scopeKey && current.suggestion?.id === parsed.data.id) return current;
      return { scopeKey, suggestion: parsed.data };
    });
  }, [scopeKey]);
  const subscription = useSubscription(recommendationWatchRpc, scope, onEvent);

  useEffect(() => {
    setState((current) => current.scopeKey === scopeKey ? current : { scopeKey, suggestion: null });
  }, [scopeKey]);
  useEffect(() => {
    if (subscription.status !== "live") {
      setState((current) => current.scopeKey === scopeKey && current.suggestion === null ? current : { scopeKey, suggestion: null });
    }
  }, [subscription.status, scopeKey]);

  const suggestion = subscription.status === "live" && state.scopeKey === scopeKey ? state.suggestion : null;
  useEffect(() => {
    setExpiredId(null);
    if (!suggestion) return;
    const delay = suggestion.expiresAt - Date.now();
    if (!Number.isFinite(delay) || delay <= 0) {
      setExpiredId(suggestion.id);
      return;
    }
    const timer = setTimeout(() => setExpiredId(suggestion.id), delay + 1);
    return () => clearTimeout(timer);
  }, [suggestion?.id, suggestion?.expiresAt]);
  useEffect(() => {
    if (usedRef.current === suggestion?.id) return;
    usedRef.current = null;
    setUsed(null);
  }, [suggestion?.id]);
  useEffect(() => {
    liveRef.current.mounted = true;
    return () => { liveRef.current = { id: null, expiresAt: 0, mounted: false }; };
  }, []);

  const matchesTurn = Boolean(
    suggestion
    && currentTurn
    && suggestion.agentId === currentTurn.agentId
    && suggestion.turnId === currentTurn.turnId,
  );
  const current = visible && suggestion && matchesTurn && expiredId !== suggestion.id && used !== suggestion.id ? suggestion : null;
  liveRef.current = { id: current?.id ?? null, expiresAt: current?.expiresAt ?? 0, mounted: liveRef.current.mounted };
  if (!current) return null;

  const press = (capturedId: string, text: string) => {
    const live = liveRef.current;
    if (!live.mounted || disabledRef.current || !live.id || live.id !== capturedId || usedRef.current === capturedId) return;
    if (pendingRef.current === capturedId) return;
    if (!Number.isFinite(live.expiresAt) || Date.now() >= live.expiresAt) {
      setExpiredId(capturedId);
      liveRef.current = { ...liveRef.current, id: null };
      return;
    }
    const finish = (ok: boolean) => {
      if (pendingRef.current === capturedId) {
        pendingRef.current = null;
        if (liveRef.current.mounted) setPendingId((currentId) => currentId === capturedId ? null : currentId);
      }
      if (!ok || !liveRef.current.mounted || liveRef.current.id !== capturedId) return;
      usedRef.current = capturedId;
      setUsed(capturedId);
      liveRef.current = { ...liveRef.current, id: null };
    };
    let result: RecommendationSelectResult;
    try {
      result = onSelectRef.current(text);
    } catch {
      return;
    }
    if (result && typeof (result as Promise<boolean>).then === "function") {
      pendingRef.current = capturedId;
      setPendingId(capturedId);
      void (result as Promise<boolean>).then(finish, () => finish(false));
      return;
    }
    if (result) finish(true);
  };
  const busy = disabled || pendingId === current.id;

  return (
    <View
      testID="recommended-replies"
      accessibilityLabel={t("Suggested replies")}
      accessibilityLiveRegion="polite"
      style={{ width: "100%", alignItems: "flex-start", gap: 3, marginTop: 2 }}
    >
      <Text style={{ fontSize: ui(11), color: colors.foregroundMuted }}>{t("Suggested replies")}</Text>
      <View style={{ width: "100%", maxWidth: "100%", flexDirection: "row", flexWrap: "wrap", alignItems: "flex-start", gap: 4 }}>
        {current.replies.map((reply, index) => (
          <Pressable
            key={`${current.id}:${index}`}
            testID={`recommended-reply:${index}`}
            accessibilityRole="button"
            accessibilityState={{ disabled: busy }}
            accessibilityLabel={reply}
            disabled={busy}
            onPress={() => press(current.id, reply)}
            style={({ pressed }) => ({
              minHeight: compact ? 36 : 30,
              maxWidth: "100%",
              flexShrink: 1,
              justifyContent: "center",
              paddingVertical: compact ? 6 : 4,
              paddingHorizontal: 10,
              borderRadius: 12,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: pressed ? colors.surface2 : colors.surface1,
              opacity: busy ? 0.5 : pressed ? 0.8 : 1,
            })}
          >
            <Text style={{ fontSize: ui(compact ? 12.5 : 12), lineHeight: ui(compact ? 17 : 16), color: colors.foreground }}>{reply}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

export const SuggestedReplies = memo(function SuggestedReplies(props: SuggestedRepliesProps) {
  if (!props.scope) return null;
  const key = `${props.hostKey}:${JSON.stringify(props.scope)}`;
  return <SubscribedSuggestedReplies key={key} {...props} scope={props.scope} />;
});

export const RecommendationSlot = memo(function RecommendationSlot({ store, colors, compact, hostKey, scope, currentTurn }: {
  store: RecommendationSlotStore;
  colors: PluginTheme["colors"];
  compact: boolean;
  hostKey: string;
  scope: RecommendationWatchScope;
  currentTurn: RecommendationTurn;
}) {
  const visible = useSyncExternalStore(store.subscribe, store.getVisible, store.getVisible);
  const disabled = useSyncExternalStore(store.subscribe, store.getDisabled, store.getDisabled);
  const onSelect = useCallback((text: string) => store.select(text), [store]);
  return <SuggestedReplies colors={colors} compact={compact} hostKey={hostKey} scope={scope} currentTurn={currentTurn} visible={visible} disabled={disabled} onSelect={onSelect} />;
});
