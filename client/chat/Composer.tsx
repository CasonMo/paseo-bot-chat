import type { PluginTheme } from "@getpaseo/plugin";
import type { PaseoAgent, PaseoAgentSendOptions } from "../paseo";
import { Icon, Modal, SettingsAction, SettingsCard, SettingsRow, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Platform, Pressable, Text, View, useWindowDimensions, type TextInput as NativeTextInput } from "react-native";
import { newAttachmentId, toWire, type ComposerAttachment } from "../../shared/attachments";
import type { Bot } from "../../shared/bot";
import { expandLearn, LEARN_COMMAND } from "../../shared/skills";
import { AttachmentPill, PendingAttachmentPill } from "../AttachmentPill";
import type { BotHost } from "../data";
import { CONTENT_MAX_WIDTH, errorText, nativeTokens, placeholderColor } from "../native";
import { newMessageId, rememberSent } from "../sent-attachments";
import { stopAgent } from "../stop-agent";
import { AttachmentButton } from "./AttachmentButton";
import { domNode, focusWithRetries, listenForFileDrop, listenForImagePaste, listenForQueueShortcut, surfaceIsVisible } from "../web";
import { content, ui } from "../typography";
import type { ChatPaneProps, OutgoingMessage } from "../ChatPane";
import { CommandMenu } from "./composer/CommandMenu";
import { ContextMeter } from "./composer/ContextMeter";
import { prioritizeQueuedMessage, queueMessage, readQueuedMessages, removeQueuedMessage, setQueuedMessagesPaused, takeQueuedMessage, updateQueuedMessage, useDraftAttachmentPending, useDraftCreationPending, useDraftStore, useQueue } from "./composer/drafts";
import { listenForDraftMutation, mutateDraft } from "./composer/draft-mutations";
import { beginDraftAttachments, draftCreationGuard, isDraftAttachmentPending, isDraftCreationPending } from "./composer/draft-creation";
import { useInputHeight } from "./composer/height";
import {
  agentHasActiveWork,
  applyCommand,
  canDrainAgentQueue,
  commandQuery,
  composerDraftKey,
  contextUsage,
  filterCommands,
  isImeComposing,
  MIN_INPUT_HEIGHT_NATIVE,
  MIN_INPUT_HEIGHT_WEB,
  resolveActiveSendBehavior,
  resolveEnterKey,
  resolveMaxInputHeight,
  resolvePrimaryAction,
  restoreFailedSend,
  shouldDrainQueue,
  submitAccessibilityLabel,
  type ComposerKeyEvent,
  type QueuedMessage,
  type SlashCommand,
  withPluginCommands,
} from "./composer/logic";
import { tooltip } from "../ui/Tooltip";
import { t } from "../i18n";
import { QuotePreview } from "./QuotePreview";
import { quotePrefix, type QuotedMessage } from "./quote";
import { useAttachmentUpload } from "./useAttachmentUpload";
import { useQueueDrain } from "./useQueueDrain";
import { ActionDialog } from "./ActionDialog";

type Colors = PluginTheme["colors"];
type Permission = PaseoAgent["pendingPermissions"][number];

const web = Platform.OS === "web";
/** Paseo's palette: red-600 for the stop button, red-500 for inline send errors. */
const RED_600 = "#dc2626";
const RED_500 = "#ef4444";
const FAILED_TO_SEND = "Failed to send message";

interface ComposerProps {
  colors: Colors;
  bot: Bot;
  host: BotHost;
  agentId: string | null;
  running: boolean;
  layout: ChatPaneProps["layout"];
  bottomInset: number;
  /** The chat's live agent snapshot: pending permissions (stop), last usage (context meter). */
  agent?: PaseoAgent | null;
  /** False while the chat snapshot is loading or failed to sync; unknown is never treated as idle. */
  snapshotKnown?: boolean;
  quoted?: QuotedMessage | null;
  onClearQuote?(): void;
  onStart(message: OutgoingMessage): Promise<void>;
  /** Shows the text at once, removes it on failure, and refreshes the timeline once accepted. */
  onMessageState?(message: { messageId: string; text: string }, state: "pending" | "sent" | "failed"): void;
}

/** One composer per chat, so each chat keeps its own draft, height and queue. */
export function Composer(props: ComposerProps) {
  const draftKey = composerDraftKey(props.host.key, props.bot.id, props.agentId);
  return <ChatComposer key={draftKey} draftKey={draftKey} {...props} />;
}

const PLUGIN_COMMANDS: SlashCommand[] = [{ ...LEARN_COMMAND, kind: "command" }];

// Commands are listed per live session; cache them per agent for the session.
const commandCache = new Map<string, Promise<{ commands: SlashCommand[]; error: string | null }>>();

// Paseo's composer (composer/index.tsx + composer/input/input.tsx): the queue track and any
// send error above a surface1 card with a borderAccent frame, radius 16; attachment tray,
// auto-growing input, then a toolbar with "Add attachment" on the left and the context
// meter and send/stop button on the right.
function ChatComposer({ colors, bot, host, agentId, running, layout, bottomInset, agent, snapshotKnown = true, quoted, onClearQuote, onStart, onMessageState, draftKey }: ComposerProps & { draftKey: string }) {
  const toast = useToast();
  const tokens = nativeTokens(colors);
  const { height: windowHeight } = useWindowDimensions();
  const drafts = useDraftStore();
  const creationPending = useDraftCreationPending(drafts, draftKey) && agentId === null;
  const attachmentsPending = useDraftAttachmentPending(drafts, draftKey) && agentId === null;
  const initial = useMemo(() => drafts.get(draftKey), [drafts, draftKey]);
  const [text, setText] = useState(initial?.text ?? "");
  const [attachments, setAttachments] = useState<ComposerAttachment[]>(initial?.attachments ?? []);
  const [processing, setProcessing] = useState(false);
  const [stopping, setStopping] = useState(false);
  const stopLock = useRef(false);
  const [sendingQueueId, setSendingQueueId] = useState<string | null>(null);
  const [queueBlocked, setQueueBlocked] = useState(false);
  const [directAwaiting, setDirectAwaiting] = useState(false);
  const [stopDialog, setStopDialog] = useState<{ turnId: string | null; permissionIds: string[] } | null>(null);
  const [priorityDialog, setPriorityDialog] = useState<{ itemId: string; kind: "steer" | "send-now" } | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [pasting, setPasting] = useState(false);
  const pasteGuard = useRef<(() => boolean) | null>(null);
  const [commandState, setCommandState] = useState<{ agentId: string; commands: SlashCommand[]; error: string | null } | null>(null);
  const [activeCommand, setActiveCommand] = useState(0);
  const [commandsDismissed, setCommandsDismissed] = useState(false);

  const inputRef = useRef<NativeTextInput>(null);
  const outerRef = useRef<View>(null);
  const mounted = useRef(true);
  const touched = useRef(false);
  const latest = useRef({ text, attachments });
  latest.current = { text, attachments };

  const { pending, addFiles, addFilesRef } = useAttachmentUpload({
    botId: bot.id,
    canUpload: host.isLocal,
    onAdd: (attachment) => mutateDraft(drafts, draftKey, (current) => ({ ...current, attachments: [...current.attachments, attachment] })),
    blocked: agentId === null && isDraftCreationPending(drafts, draftKey),
    blockedMessage: t("Wait for the new chat to open before adding attachments."),
    onStart: agentId === null ? () => beginDraftAttachments(drafts, draftKey) : undefined,
  });

  const [queueReady, setQueueReady] = useState(false);
  const queue = useQueue(draftKey, () => toast.error(t("Couldn't save the queued messages. Retrying shortly.")), () => setQueueReady(true));
  const permissions: Permission[] = agent?.pendingPermissions ?? [];
  // Pause belongs to the queued items themselves, so an emptied or remotely resumed
  // queue never leaves a hidden local pause blocking new input.
  const queuePaused = queue.some((entry) => entry.paused);
  const hasSnapshot = agent !== undefined;
  const knownSnapshot = snapshotKnown && (!hasSnapshot || agent !== null);
  const agentBusy = agentHasActiveWork(agent, running);
  const knownIdle = agentId !== null && canDrainAgentQueue(agent, { running, known: knownSnapshot });
  const canStop = knownSnapshot && agentBusy && agentId !== null && !!host.api;
  const dialogOpen = !!stopDialog || !!priorityDialog;
  const desktopWeb = layout.platform === "web" && !layout.compact;
  const buttonIconSize = web ? 16 : 20;
  const hasContent = text.trim().length > 0 || attachments.length > 0;
  const loading = processing || creationPending || attachmentsPending || pending.length > 0;
  const sendDisabled = !host.api || loading;
  const primary = resolvePrimaryAction({ hasContent, running: canStop, loading });
  const loadingRef = useRef(loading);
  loadingRef.current = loading;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // ------------------------------------------------------------ drafts

  const updateText = (next: string) => {
    touched.current = true;
    latest.current = { ...latest.current, text: next };
    setText(next);
    drafts.set(draftKey, latest.current);
  };
  const updateAttachments = (update: (current: ComposerAttachment[]) => ComposerAttachment[]) => {
    touched.current = true;
    const next = update(latest.current.attachments);
    latest.current = { ...latest.current, attachments: next };
    setAttachments(next);
    drafts.set(draftKey, latest.current);
  };

  // Hydration uses the public device settings API. Edits and clears made while
  // it loads win over persisted drafts, and a slow load never overwrites typing.
  useEffect(() => {
    let alive = true;
    const hydrate = () => {
      if (!alive || touched.current) return;
      const draft = drafts.get(draftKey);
      latest.current = { text: draft?.text ?? "", attachments: draft?.attachments ?? [] };
      setText(latest.current.text);
      setAttachments(latest.current.attachments);
    };
    const remove = drafts.subscribe(hydrate);
    void drafts.load().then(hydrate).catch((error) => { if (alive) toast.error(errorText(error)); });
    return () => {
      alive = false;
      remove();
      if (touched.current) {
        drafts.set(draftKey, latest.current);
        void drafts.flush().catch(() => {});
      }
    };
  }, [drafts, draftKey]);

  // ------------------------------------------------------------ input

  const minHeight = web ? MIN_INPUT_HEIGHT_WEB : MIN_INPUT_HEIGHT_NATIVE;
  const inputHeight = useInputHeight(inputRef, text, minHeight, resolveMaxInputHeight(windowHeight), content());
  const focusInput = () => {
    if (web) focusWithRetries(() => domNode(inputRef.current));
    else inputRef.current?.focus();
  };

  useEffect(() => listenForDraftMutation(drafts, draftKey, {
    isActive: () => mounted.current && surfaceIsVisible(outerRef.current),
    read: () => latest.current,
    apply: (next, focus) => {
      touched.current = true;
      latest.current = next;
      setText(next.text);
      setAttachments(next.attachments);
      if (focus) focusInput();
    },
  }), [drafts, draftKey]);

  // Desktop web focuses the composer when a chat opens (Paseo's MessageInputAutoFocus).
  useEffect(() => (desktopWeb ? focusWithRetries(() => domNode(inputRef.current)) : undefined), []);

  // ------------------------------------------------------------ attachments

  // Web: pasting images into the input attaches them.
  useEffect(() => listenForImagePaste(domNode(inputRef.current), (files) => void addFilesRef.current(files)), []);

  // Web: dropping files anywhere on the chat pane attaches them (Paseo's FileDropZone).
  useEffect(() => {
    const own = domNode(outerRef.current);
    return listenForFileDrop(own?.parentElement ?? own, {
      label: t("Drop files here"),
      background: colors.surface0,
      foreground: colors.foreground,
      isEnabled: () => !loadingRef.current && !!host.api && (agentId !== null || !isDraftCreationPending(drafts, draftKey)),
      onFiles: (files) => void addFilesRef.current(files),
    });
  }, [colors.surface0, colors.foreground, host.api]);

  // ------------------------------------------------------------ sending

  const resumeQueue = () => {
    if (queue.some((entry) => entry.paused)) setQueuedMessagesPaused(draftKey, false);
    setQueueBlocked(false);
    setSendError(null);
  };

  const deliver = async (message: { text: string; attachments: ComposerAttachment[]; messageId?: string }) => {
    const typed = message.text.trim();
    // /learn only works where the plugin's tools are mounted (bots on this host).
    const outgoing = (agentId && host.isLocal ? expandLearn(typed) : null) ?? (typed || t("See the attached files."));
    const messageId = message.messageId ?? newMessageId();
    const wire = toWire(message.attachments);
    rememberSent(messageId, outgoing, message.attachments);
    onMessageState?.({ messageId, text: outgoing }, "pending");
    try {
      if (agentId && host.api) {
        const handle = host.api.agents.ref(agentId);
        const snapshot = await handle.refresh();
        if (!snapshot) throw new Error(t("This chat is no longer available. Start a new chat."));
        if (snapshot.agent.archivedAt) throw new Error(t("This chat is archived. Start a new chat."));
        // Always explicit: Paseo defaults an omitted value to interrupt, and a
        // human steer can replace a live turn on providers that cannot steer.
        const options = {
          messageId,
          activeTurnBehavior: resolveActiveSendBehavior("queue", permissions.length > 0),
          ...(wire.images.length ? { images: wire.images } : {}),
          ...(wire.attachments.length ? { attachments: wire.attachments } : {}),
        } as PaseoAgentSendOptions;
        await handle.send(outgoing, options);
      } else {
        await onStart({ text: outgoing, messageId, ...wire });
      }
      onMessageState?.({ messageId, text: outgoing }, "sent");
    } catch (error) {
      onMessageState?.({ messageId, text: outgoing }, "failed");
      throw error;
    }
  };

  const errorMessage = (error: unknown) => (error instanceof Error && error.message ? error.message : FAILED_TO_SEND);

  // composer/submit.ts: clear at once so typing can continue, put everything back on failure.
  const send = async () => {
    if (agentId === null && (isDraftCreationPending(drafts, draftKey) || isDraftAttachmentPending(drafts, draftKey))) return;
    const body = text.trim();
    const prefix = quoted ? quotePrefix(quoted) : "";
    const message = { text: `${prefix}${body}`, attachments };
    if ((!body && message.attachments.length === 0) || !host.api) return;
    updateText("");
    updateAttachments(() => []);
    onClearQuote?.();
    setSendError(null);
    setProcessing(true);
    try {
      await deliver(message);
      // Give the agent a moment to report the new turn before any queued message drains.
      if (agentId && mounted.current) setDirectAwaiting(true);
    } catch (error) {
      try { await mutateDraft(drafts, draftKey, (current) => restoreFailedSend(message, current)); }
      catch (recoveryError) { toast.error(errorText(recoveryError)); }
      if (mounted.current && surfaceIsVisible(outerRef.current)) setSendError(errorMessage(error));
      else toast.error(errorMessage(error));
    } finally {
      if (mounted.current) setProcessing(false);
    }
  };

  const enqueue = () => {
    const body = text.trim();
    if (!body && attachments.length === 0) return;
    const message = { text: `${quoted ? quotePrefix(quoted) : ""}${body}`, attachments };
    const id = newMessageId();
    queueMessage(draftKey, { id, messageId: id, ...(queuePaused ? { paused: true } : {}), ...message });
    updateText("");
    updateAttachments(() => []);
    onClearQuote?.();
  };

  const queueOrSend = () => {
    if (agentId === null) void send();
    else if (queueReady && knownIdle && queue.length === 0 && !queuePaused && !queueBlocked && !directAwaiting && !processing) void send();
    else enqueue();
  };
  const defaultAction = queueOrSend;
  const alternateAction = queueOrSend;
  const handledByKeyDown = useRef(false);

  // After a direct send, give the agent a moment to report running before draining.
  useEffect(() => {
    if (!directAwaiting) return;
    if (agentBusy || !knownSnapshot) setDirectAwaiting(false);
  }, [directAwaiting, agentBusy, knownSnapshot]);
  useEffect(() => {
    if (!directAwaiting) return;
    const timer = setTimeout(() => setDirectAwaiting(false), 4000);
    return () => clearTimeout(timer);
  }, [directAwaiting]);

  useQueueDrain({
    queue,
    canDrain: shouldDrainQueue({
      busy: !queueReady || !knownIdle || queuePaused || queueBlocked || dialogOpen || processing || directAwaiting,
      queued: queue.length,
      inFlight: false,
      hasAgent: !!host.api && agentId !== null,
    }),
    readQueue: () => readQueuedMessages(draftKey),
    send: async (next) => {
      const messageId = next.messageId ?? next.id;
      if (!next.messageId) updateQueuedMessage(draftKey, { ...next, messageId });
      setSendingQueueId(next.id);
      try {
        await deliver({ text: next.text, attachments: next.attachments, messageId });
        return "sent";
      } catch (error) {
        if (mounted.current) {
          setSendError(errorMessage(error));
          setQueueBlocked(true);
        }
        return "failed";
      } finally {
        if (mounted.current) setSendingQueueId((current) => (current === next.id ? null : current));
      }
    },
    remove: (id) => removeQueuedMessage(draftKey, id),
    awaitRunning: true,
    running: agentBusy,
    awaitTimeoutMs: 4000,
  });

  const requestSteer = (item: QueuedMessage) => {
    if (!queue.some((entry) => entry.id === item.id)) return;
    if (sendingQueueId === item.id) return;
    setPriorityDialog({ itemId: item.id, kind: "steer" });
  };

  const requestSendNow = (item: QueuedMessage) => {
    if (!queue.some((entry) => entry.id === item.id)) return;
    if (sendingQueueId === item.id) return;
    if (knownIdle) {
      prioritizeQueuedMessage(draftKey, item.id);
      resumeQueue();
      return;
    }
    setPriorityDialog({ itemId: item.id, kind: "send-now" });
  };

  const confirmPriority = () => {
    const dialog = priorityDialog;
    setPriorityDialog(null);
    if (!dialog) return;
    prioritizeQueuedMessage(draftKey, dialog.itemId);
    if (dialog.kind === "send-now") resumeQueue();
  };

  const editQueued = (item: QueuedMessage) => {
    if (sendingQueueId === item.id) return;
    if (!takeQueuedMessage(draftKey, item.id)) return;
    updateText(item.text);
    updateAttachments(() => item.attachments);
    focusInput();
  };

  // ------------------------------------------------------------ stop

  const requestStop = () => {
    if (!canStop || !agentId || !host.api || stopLock.current || dialogOpen) return;
    setStopDialog({ turnId: agent?.activeTurn?.turnId ?? null, permissionIds: permissions.map((permission) => permission.id) });
  };

  // The public reload API interrupts active work while preserving this chat's history.
  const confirmStop = async () => {
    const dialog = stopDialog;
    setStopDialog(null);
    if (!dialog || !agentId || !host.api || stopLock.current) return;
    stopLock.current = true;
    setStopping(true);
    const queuedNow = readQueuedMessages(draftKey);
    const wasPaused = queuedNow.some((entry) => entry.paused);
    const pauseAdded = queuedNow.length > 0 && !wasPaused;
    if (queuedNow.length > 0) setQueuedMessagesPaused(draftKey, true);
    try {
      const result = await stopAgent(host.api, agentId, dialog);
      if (result.stopped) toast.show(t("Stopped. Queued messages stay paused until you resume them."), { variant: "success" });
      else {
        // The confirmed stop did not run; don't leave an ordinary queue paused.
        if (pauseAdded) setQueuedMessagesPaused(draftKey, false);
        toast.show(t(result.reason === "changed" ? "That turn already ended or changed, so nothing was stopped." : "There was no active turn to stop."));
      }
    } catch (error) {
      if (pauseAdded) setQueuedMessagesPaused(draftKey, false);
      toast.error(errorText(error));
    } finally {
      stopLock.current = false;
      if (mounted.current) setStopping(false);
    }
    focusInput();
  };

  // ------------------------------------------------------------ /commands

  const query = agentId ? commandQuery(text) : null;
  const commandsVisible = query !== null && !commandsDismissed;
  // Browsers don't fire keypress for Cmd/Ctrl+Enter, so the shortcut listens on keydown.
  useEffect(
    () =>
      listenForQueueShortcut(
        domNode(inputRef.current),
        () => agentId !== null && !sendDisabled && !loading && !commandsVisible,
        () => {
          handledByKeyDown.current = true;
          alternateAction();
          setTimeout(() => { handledByKeyDown.current = false; }, 0);
        },
      ),
    [agentId, sendDisabled, loading, text, attachments, quoted, commandsVisible],
  );
  useEffect(() => {
    if (query === null) setCommandsDismissed(false);
    setActiveCommand(0);
  }, [query]);
  useEffect(() => {
    if (!commandsVisible || !agentId || !host.api || commandState?.agentId === agentId) return;
    const api = host.api;
    let promise = commandCache.get(agentId);
    if (!promise) {
      promise = api.agents
        .ref(agentId)
        .commands()
        .then((result) => ({ commands: result.commands as SlashCommand[], error: result.error }))
        .catch((error: unknown) => ({ commands: [], error: errorText(error) }));
      commandCache.set(agentId, promise);
      // Don't cache failures: the next chat visit asks again.
      void promise.then((result) => result.error && commandCache.delete(agentId));
    }
    let alive = true;
    void promise.then((result) => alive && setCommandState({ agentId, ...result }));
    return () => {
      alive = false;
    };
  }, [commandsVisible, agentId, host.api]);
  const providerCommands = commandState?.agentId === agentId ? commandState.commands : [];
  const commandList = commandsVisible ? filterCommands(withPluginCommands(host.isLocal ? PLUGIN_COMMANDS : [], providerCommands), query ?? "") : [];
  const selectCommand = (command: SlashCommand) => {
    updateText(applyCommand(command));
    setCommandsDismissed(true);
    focusInput();
  };

  // ------------------------------------------------------------ keys

  const onKeyPress = (event: { nativeEvent: unknown; preventDefault?: () => void }) => {
    if (layout.platform !== "web") return;
    const key = event.nativeEvent as ComposerKeyEvent;
    if (isImeComposing(key)) return;
    const consume = (effect: () => void) => {
      event.preventDefault?.();
      effect();
    };
    const count = commandList.length;
    if (commandsVisible && count > 0) {
      if (key.key === "ArrowDown") return consume(() => setActiveCommand((index) => (index + 1) % count));
      if (key.key === "ArrowUp") return consume(() => setActiveCommand((index) => (index - 1 + count) % count));
      if ((key.key === "Enter" && !key.shiftKey) || key.key === "Tab") return consume(() => selectCommand(commandList[Math.min(activeCommand, count - 1)]!));
    }
    if (commandsVisible && key.key === "Escape") return consume(() => setCommandsDismissed(true));
    // Paseo's Escape shortcut asks for the same explicit Stop confirmation as the button.
    if (key.key === "Escape" && canStop && !dialogOpen) return consume(requestStop);
    const action = resolveEnterKey(key, { submitOnEnter: desktopWeb, running: !knownIdle, canQueue: agentId !== null });
    // While a send or upload is in flight Enter falls through to a newline, like Paseo.
    if (!action || sendDisabled || loading) return;
    if (action === "alternate" && handledByKeyDown.current) {
      handledByKeyDown.current = false;
      event.preventDefault?.();
      return;
    }
    consume(action === "alternate" ? alternateAction : defaultAction);
  };

  // ------------------------------------------------------------ render

  const usage = contextUsage(agent?.lastUsage);
  const placeholder = agentId ? (layout.compact ? t("Message, /commands") : t("Message {{name}}, or use /commands and /skills", { name: bot.name })) : t("Message {{name}}", { name: bot.name });
  const webInputStyle = web ? ({ lineHeight: content() * 1.4, outlineStyle: "none", outlineWidth: 0 } as object) : null;

  return (
    <View ref={outerRef} collapsable={false} style={{ width: "100%", minHeight: 75, alignItems: "center", paddingHorizontal: 16, paddingBottom: 16 + bottomInset, flexShrink: 1, backgroundColor: colors.surface0 }}>
      <View style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH, gap: 12, flexShrink: 1 }}>
        {queue.length > 0 ? (
          <View style={{ gap: 8 }}>
            {queuePaused || queueBlocked ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Text style={{ flex: 1, color: colors.foregroundMuted, fontSize: ui(12) }}>
                  {t(queueBlocked ? "A queued message failed to send. Retry when ready." : "Queue paused after Stop. Resume when ready.")}
                </Text>
                <Pressable accessibilityRole="button" accessibilityLabel={t("Resume queue")} onPress={resumeQueue} style={({ pressed }) => ({ paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6, backgroundColor: pressed ? colors.surface2 : "transparent" })}>
                  <Text style={{ fontSize: ui(12), fontWeight: "600", color: colors.accent }}>{t("Resume")}</Text>
                </Pressable>
              </View>
            ) : null}
            {queue.map((item) => (
              <QueuedRow key={item.id} colors={colors} item={item} busy={sendingQueueId === item.id} onEdit={() => editQueued(item)} onSteer={() => requestSteer(item)} onSendNow={() => requestSendNow(item)} />
            ))}
          </View>
        ) : null}
        {sendError ? (
          <Text accessibilityRole="alert" style={{ color: RED_500, fontSize: ui(14) }}>
            {sendError}
          </Text>
        ) : null}
        <View style={{ position: "relative", width: "100%", flexShrink: 1 }}>
          {commandsVisible ? (
            <CommandMenu
              colors={colors}
              commands={commandList}
              activeIndex={activeCommand}
              loading={commandState?.agentId !== agentId}
              error={commandState?.agentId === agentId ? commandState.error : null}
              onHover={setActiveCommand}
              onSelect={selectCommand}
            />
          ) : null}
          <View
            style={{
              flexShrink: 1,
              gap: 12,
              backgroundColor: colors.surface1,
              borderWidth: 1,
              borderColor: tokens.borderAccent,
              borderRadius: 16,
              paddingVertical: layout.compact ? 8 : 16,
              paddingHorizontal: layout.compact ? 12 : 16,
            }}
          >
            {quoted ? <QuotePreview colors={colors} quoted={quoted} onClear={() => onClearQuote?.()} /> : null}
            {attachments.length > 0 || pending.length > 0 ? (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                {attachments.map((attachment) => (
                  <AttachmentPill
                    key={attachment.id}
                    colors={colors}
                    attachment={attachment}
                    alwaysShowRemove={!web || layout.compact}
                    disabled={processing}
                    onRemove={() => updateAttachments((current) => current.filter((entry) => entry.id !== attachment.id))}
                  />
                ))}
                {pending.map((entry) => (
                  <PendingAttachmentPill key={entry.id} colors={colors} name={entry.name} />
                ))}
              </View>
            ) : null}
            <TextInput
              ref={inputRef}
              accessibilityLabel={t("Message {{name}}", { name: bot.name })}
              value={text}
              onChangeText={updateText}
              placeholder={placeholder}
              placeholderTextColor={placeholderColor(colors)}
              multiline
              scrollEnabled={inputHeight.scrollEnabled}
              onLayout={inputHeight.onLayout}
              editable={!!host.api}
              onKeyPress={onKeyPress}
              style={[
                { flexShrink: 1, width: "100%", color: colors.foreground, fontSize: content(), fontWeight: "normal", padding: 0, textAlignVertical: "top" },
                webInputStyle,
                inputHeight.style,
              ]}
            />
            <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "flex-end", justifyContent: "space-between", marginHorizontal: -6 }}>
              <View style={{ minWidth: 0, flexShrink: 1, flexGrow: 1, flexDirection: "row", alignItems: "flex-end" }}>
                <AttachmentButton
                  colors={colors}
                  compact={layout.compact}
                  disabled={!host.api || creationPending}
                  onFiles={addFiles}
                  draftCurrent={agentId === null ? draftCreationGuard(drafts, draftKey) : undefined}
                  onPasteText={web ? undefined : () => {
                    if (agentId === null && isDraftCreationPending(drafts, draftKey)) return;
                    pasteGuard.current = draftCreationGuard(drafts, draftKey);
                    setPasting(true);
                  }}
                />
              </View>
              <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: 4 }}>
                {agentId ? (
                  <View style={{ width: 28, height: 28, flexShrink: 0, alignItems: "center", justifyContent: "center" }}>
                    <ContextMeter
                      colors={colors}
                      usage={usage}
                      pending={agent?.status === "initializing" || running}
                      glyphSize={layout.compact ? 16 : buttonIconSize}
                    />
                  </View>
                ) : null}
                {primary === "send" ? (
                  <RoundButton
                    label={t(submitAccessibilityLabel({ busy: agentId !== null && !knownIdle }))}
                    compact={layout.compact}
                    background={colors.accent}
                    disabled={sendDisabled}
                    onPress={defaultAction}
                  >
                    {loading ? <ActivityIndicator size="small" color={colors.accentForeground} /> : <Icon name="ArrowUp" size={buttonIconSize} color={colors.accentForeground} />}
                  </RoundButton>
                ) : primary === "active" && canStop ? (
                  <RoundButton label={stopping ? t("Canceling agent") : t("Stop agent")} compact={layout.compact} background={RED_600} disabled={stopping} onPress={requestStop}>
                    {stopping ? <ActivityIndicator size="small" color="#ffffff" /> : <FilledSquare size={buttonIconSize} />}
                  </RoundButton>
                ) : null}
              </View>
            </View>
          </View>
        </View>
      </View>
      {pasting ? (
        <PasteTextSheet
          colors={colors}
          onClose={() => setPasting(false)}
          onAttach={(pasted, title) => {
            if (agentId === null && (!pasteGuard.current?.() || isDraftCreationPending(drafts, draftKey))) {
              toast.error(t("The chat changed while adding text. Add the attachment to the open thread."));
              return;
            }
            updateAttachments((current) => [...current, { kind: "text", id: newAttachmentId(), name: title, size: pasted.length, text: pasted }]);
            setPasting(false);
          }}
        />
      ) : null}
      <ActionDialog
        colors={colors}
        open={!!priorityDialog}
        title={t(priorityDialog?.kind === "send-now" ? "Send after this turn?" : "Steer after this turn?")}
        message={t(priorityDialog?.kind === "send-now"
          ? "The bot is still working. Sending now can't safely interrupt the current turn; the message moves to the front and sends after this turn ends."
          : "Steering a live turn can replace it on some providers and clear a pending permission. This version only queues safely: the message moves to the front and sends after the current turn ends.")}
        confirmLabel={t("Send after this turn")}
        cancelLabel={t("Keep queued")}
        onConfirm={confirmPriority}
        onCancel={() => setPriorityDialog(null)}
      />
      <ActionDialog
        colors={colors}
        open={!!stopDialog}
        title={t("Stop the current task?")}
        message={`${t("This cancels the current task. It will not continue automatically. Chat history stays, and actions already completed are not undone. Queued messages stay queued and are paused until you resume them.")}${stopDialog?.permissionIds.length ? ` ${t("The pending permission request will be denied.")}` : ""}`}
        confirmLabel={t("Stop")}
        cancelLabel={t("Cancel")}
        destructive
        busy={stopping}
        onConfirm={confirmStop}
        onCancel={() => setStopDialog(null)}
      />
    </View>
  );
}

/** Paseo's 28pt round send / stop button. */
function RoundButton({ label, background, compact, disabled, onPress, children }: { label: string; background: string; compact: boolean; disabled: boolean; onPress(): void; children: ReactNode }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      {...tooltip(label)}
      disabled={disabled}
      onPress={onPress}
      style={{ width: compact ? 44 : 32, height: compact ? 44 : 32, borderRadius: compact ? 14 : 10, marginLeft: 4, alignItems: "center", justifyContent: "center", backgroundColor: background, opacity: disabled ? 0.5 : 1 }}
    >
      {children}
    </Pressable>
  );
}

/** Lucide's Square filled white (the plugin Icon has no fill): an 18/24 box with a 2/24 radius. */
function FilledSquare({ size }: { size: number }) {
  const side = Math.round((size * 18) / 24);
  return <View style={{ width: side, height: side, borderRadius: (size * 2) / 24, backgroundColor: "#ffffff" }} />;
}

/** A queued message: edit, steer into the running turn, or send after the turn. */
function QueuedRow({ colors, item, busy = false, onEdit, onSteer, onSendNow }: { colors: Colors; item: QueuedMessage; busy?: boolean; onEdit(): void; onSteer(): void; onSendNow(): void }) {
  const label = item.text || item.attachments.map((attachment) => attachment.name).join(", ");
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
        paddingHorizontal: 12,
        paddingVertical: 8,
        backgroundColor: colors.surface1,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.border,
      }}
    >
      <Text numberOfLines={2} ellipsizeMode="tail" style={{ flex: 1, color: colors.foreground, fontSize: ui(14) }}>
        {label}
      </Text>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("Edit queued message")}
          disabled={busy}
          {...tooltip(t("Edit"))}
          onPress={onEdit}
          style={{ width: 32, height: 32, borderRadius: 16, alignItems: "center", justifyContent: "center", backgroundColor: colors.surface2, opacity: busy ? 0.4 : 1 }}
        >
          <Icon name="Pencil" size={14} color={colors.foreground} />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("Steer queued message")}
          disabled={busy}
          {...tooltip(t("Steer queued message"))}
          onPress={onSteer}
          style={{ height: 32, paddingHorizontal: 8, borderRadius: 16, flexDirection: "row", alignItems: "center", gap: 4, backgroundColor: colors.surface2, opacity: busy ? 0.4 : 1 }}
        >
          <Icon name="CornerUpLeft" size={12} color={colors.accent} />
          <Text style={{ fontSize: ui(11), color: colors.accent }}>{t("Steer")}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("Send queued message now")}
          disabled={busy}
          {...tooltip(t("Send now"))}
          onPress={onSendNow}
          style={{ width: 32, height: 32, borderRadius: 16, alignItems: "center", justifyContent: "center", backgroundColor: colors.accent, opacity: busy ? 0.4 : 1 }}
        >
          <Icon name="ArrowUp" size={14} color={colors.accentForeground} />
        </Pressable>
      </View>
    </View>
  );
}

/** A private chat can also attach text pasted into this sheet. */
function PasteTextSheet({ colors, onClose, onAttach }: { colors: Colors; onClose(): void; onAttach(text: string, title: string): void }) {
  const [text, setText] = useState("");
  const tokens = nativeTokens(colors);
  return (
    <Modal title={t("Paste text")} open onOpenChange={(open) => !open && onClose()}>
      <Modal.Content>
        <SettingsCard>
          <SettingsRow label={t("Text")} hint={t("Pasted notes, an email, a log… sent alongside your message.")}>
            <TextInput
              accessibilityLabel={t("Text to attach")}
              value={text}
              onChangeText={setText}
              multiline
              placeholder={t("Paste here")}
              placeholderTextColor={placeholderColor(colors)}
              style={{
                width: "100%",
                minHeight: 140,
                color: colors.foreground,
                backgroundColor: colors.surface1,
                borderColor: tokens.borderAccent,
                borderWidth: 1,
                borderRadius: 8,
                padding: 10,
                fontSize: ui(14),
                textAlignVertical: "top",
              }}
            />
          </SettingsRow>
          <SettingsAction label={t("Attach it to the message")} actionLabel={t("Attach")} disabled={!text.trim()} onPress={() => onAttach(text, t("Pasted text ({{count}} words)", { count: text.trim().split(/\s+/).length }))} />
        </SettingsCard>
      </Modal.Content>
    </Modal>
  );
}
