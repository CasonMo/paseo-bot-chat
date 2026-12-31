import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Image, Pressable, Text, View } from "react-native";
import type { ComposerAttachment } from "../../../shared/attachments";
import type { BotAvatar } from "../../../shared/bot";
import { capMessageForRender, utf8ByteLength } from "../../../shared/text";
import { formatDuration, formatMessageTimestamp } from "../../../shared/time";
import { appSignIns } from "../../../shared/apps";
import { proposalIdOf } from "../../../shared/proposals";
import { buildToolCallPresentation, type TaskActivity, type TaskEntry, type ToolCallDetail, type ToolCallStatus } from "../../../shared/tools";
import { AttachmentPill } from "../../AttachmentPill";
import { Avatar } from "../../Avatar";
import { UserAvatar } from "../../UserAvatar";
import { Markdown } from "../../Markdown";
import { CONTENT_MAX_WIDTH, nativeTokens, withAlpha } from "../../native";
import { canSpeak } from "../../speech";
import { scrollIntoView } from "../../web";
import { content, contentLine, ui } from "../../typography";
import { ToolCallDetailsContent } from "./details";
import { useRevealedText } from "./reveal";
import type { StreamRow, TurnFooterInfo } from "./model";
import { PlanCard } from "./PlanCard";
import { ConnectCard } from "./ConnectCard";
import { ProposalCard } from "./ProposalCard";
import { RoutineRunCard } from "./RoutineRunCard";
import { InteractionCard } from "./InteractionCard";
import { HandoffCard } from "./HandoffCard";
import { TaskRunCard } from "./TaskRunCard";
import { relayStopMessage } from "./relay-stop-text";
import { extractToolSources } from "../../../shared/tool-results";
import { SourceCards } from "./SourceCards";
import { CopyButton, ExpandableBadge, isWeb, MessageAction, SpeakButton, Spinner } from "./ui";
import { t } from "../../i18n";
import { splitQuotedText } from "../quote";

type Colors = PluginTheme["colors"];
type ImageAttachment = Extract<ComposerAttachment, { kind: "image" }>;

/** Paseo's STREAM_METADATA_FONT_SIZE: timestamps, durations and the live timer are a fixed 13. */
const METADATA_SIZE = 13;
const TIMESTAMP_REVEAL_MS = 3000;

export interface RowContext {
  colors: Colors;
  /** Phone-sized layout: details open in a sheet, controls stay visible. */
  compact: boolean;
  cwd?: string;
  attachmentsFor(row: Extract<StreamRow, { kind: "user" }>): ComposerAttachment[];
  /** Opens another chat of the same bot (a routine run's own chat). */
  openChat?(agentId: string): void;
  openBotChat?(botId: string, agentId: string): void;
  openTaskTopic?(roomId: string, threadId: string): void;
  agentId: string | null;
  /** Set for bots on this host. */
  botId: string | null;
  /** The bot's device voice for reading turns aloud; undefined hides the button. */
  voice?: string | null;
  /** The row of the current find match. */
  highlightKey?: string | null;
  /** Start folded execution-process rows open. */
  expandProcess?: boolean;
  /** The bot's identity, shown above a private-chat reply block. */
  author?: { name: string; avatar: BotAvatar };
  useDraft?(text: string): void;
  quoteMessage?(row: Extract<StreamRow, { kind: "user" | "assistant" }>): void;
  bookmarkMessage?(row: Extract<StreamRow, { kind: "user" | "assistant" }>, saved: boolean): void;
  bookmarkedRows?: ReadonlySet<string>;
  /** A room handoff can start the target member's agent; the room adopts that agent. */
  adoptRoomAgent?(botId: string, agentId: string): void;
}

/** One stream item, laid out like Paseo's StreamItemWrapper (820 wide, 8 inset). */
export function RowFrame({ gapBelow, highlight, testID, children }: { gapBelow: number; /** Background of the current find match, which scrolls into view. */ highlight?: string; /** Web row identity for reading anchors (stable row key). */ testID?: string; children: ReactNode }) {
  const ref = useRef<View>(null);
  useEffect(() => {
    if (highlight) scrollIntoView(ref.current);
  }, [highlight]);
  return (
    <View ref={ref} testID={testID} style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH, alignSelf: "center", paddingHorizontal: 8, marginBottom: gapBelow, ...(highlight ? { backgroundColor: highlight, borderRadius: 8 } : {}) }}>
      {children}
    </View>
  );
}

export function RowContent({ row, context, compactBottom, hideActions = false, plainAssistant = false }: { row: StreamRow; context: RowContext; compactBottom: boolean; hideActions?: boolean; plainAssistant?: boolean }) {
  const { colors } = context;
  switch (row.kind) {
    case "user":
      return <UserMessage colors={colors} compact={context.compact} text={row.text} cardReply={row.cardReply} timestamp={row.timestamp} attachments={context.attachmentsFor(row)} actions={hideActions ? undefined : <MessageActions row={row} context={context} />} />;
    case "assistant":
      return <AssistantMessage colors={colors} text={row.text} phase={row.phase} compactBottom={compactBottom} plain={plainAssistant} author={plainAssistant ? undefined : context.author} actions={!hideActions && row.phase === "complete" ? <MessageActions row={row} context={context} /> : null} />;
    case "thought":
      return <ThoughtRow colors={colors} compact={context.compact} text={row.text} loading={row.loading} />;
    case "tool": {
      const proposalId = proposalIdOf(row);
      if (proposalId) return <ProposalCard colors={colors} compact={context.compact} proposalId={proposalId} />;
      const signIns = appSignIns(row);
      if (signIns.length) return <>{signIns.map((signIn) => <ConnectCard key={signIn.url} colors={colors} signIn={signIn} since={row.timestamp} agentId={context.agentId} botId={context.botId} />)}</>;
      return <ToolCallRow colors={colors} compact={context.compact} cwd={context.cwd} name={row.name} status={row.status} error={row.error} detail={row.detail} metadata={row.metadata} />;
    }
    case "speak":
      return <SpeakMessage colors={colors} text={row.text} />;
    case "tool-group":
      return <ToolActivityGroup row={row} context={context} />;
    case "process":
      return <ProcessRow row={row} context={context} />;
    case "todo":
      return <TodoListCard colors={colors} items={row.items} activity={row.activity} />;
    case "notification":
      return <Notification colors={colors} level={row.level} message={row.message} />;
    case "compaction":
      return <CompactionMarker colors={colors} status={row.status} trigger={row.trigger} preTokens={row.preTokens} />;
    case "routine-run":
      return <RoutineRunCard colors={colors} card={row.card} onOpenChat={context.openChat} />;
    case "interaction":
      return <InteractionCard colors={colors} compact={context.compact} initial={row.card} onUseDraft={context.useDraft} />;
    case "handoff":
      return <HandoffCard colors={colors} compact={context.compact} card={row.card} onOpenChat={context.openBotChat} onAdoptRoomAgent={context.adoptRoomAgent} />;
    case "task-run":
      return <TaskRunCard colors={colors} card={row.card} onOpen={context.openTaskTopic ? () => context.openTaskTopic?.(row.card.roomId, row.card.threadId) : context.openBotChat ? () => context.openBotChat?.(row.card.botId, row.card.agentId) : undefined} />;
    case "relay-stop":
      return <Notification colors={colors} level="warning" message={relayStopMessage(row.reason, row.targetName)} />;
    case "foreign-plugin":
      return <ForeignPluginCard colors={colors} row={row} />;
  }
}

/** Quote and save actions, rendered outside a message's block. */
export function RowActions({ row, context }: { row: StreamRow; context: RowContext }) {
  if (row.kind !== "user" && row.kind !== "assistant") return null;
  return <MessageActions row={row} context={context} />;
}

function ForeignPluginCard({ colors, row }: { colors: Colors; row: Extract<StreamRow, { kind: "foreign-plugin" }> }) {
  return (
    <View style={{ marginVertical: 12, padding: 12, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon name="LayoutGrid" size={16} color={colors.accent} />
        <Text style={{ color: colors.foreground, fontSize: ui(14), fontWeight: "600" }}>{t("Generative UI")}</Text>
        {row.complete === false ? <Spinner color={colors.foregroundMuted} /> : null}
      </View>
      <Text style={{ color: colors.foregroundMuted, fontSize: ui(12) }}>{t("Interactive card. Open this chat in Paseo to use it.")}</Text>
      {row.code ? <Markdown text={`\`\`\`\`${row.language ?? "ui"}\n${capMessageForRender(row.code)}\n\`\`\`\``} /> : null}
    </View>
  );
}

function MessageActions({ row, context }: { row: Extract<StreamRow, { kind: "user" | "assistant" }>; context: RowContext }) {
  const saved = context.bookmarkedRows?.has(row.key) ?? false;
  const hasText = row.text.trim().length > 0;
  const compact = context.compact;
  return <>
    {hasText ? <CopyButton colors={context.colors} compact={compact} getContent={() => row.text} label={t("Copy message")} style={{ alignSelf: "center", marginLeft: compact ? 0 : -4 }} /> : null}
    {context.quoteMessage && hasText && row.text.length <= 64_000 ? <MessageAction colors={context.colors} compact={compact} icon="Reply" label={t("Quote in reply")} onPress={() => context.quoteMessage?.(row)} /> : null}
    {context.bookmarkMessage ? <MessageAction colors={context.colors} compact={compact} icon={saved ? "BookmarkCheck" : "Bookmark"} label={saved ? t("Remove bookmark") : t("Save message")} active={saved} onPress={() => context.bookmarkMessage?.(row, !saved)} /> : null}
  </>;
}

// ---------------------------------------------------------------- user


const UserMessage = memo(function UserMessage({ colors, compact, text, cardReply, timestamp, attachments, actions }: { colors: Colors; compact: boolean; text: string; cardReply?: string; timestamp: number; attachments: ComposerAttachment[]; actions?: ReactNode }) {
  const [hovered, setHovered] = useState(false);
  const [lightbox, setLightbox] = useState<ImageAttachment | null>(null);
  const [showOriginal, setShowOriginal] = useState(false);
  const hasText = text.trim().length > 0;
  const quoted = splitQuotedText(text);
  const bodyText = quoted ? quoted.body : text;
  const quoteText = quoted ? quoted.text.replace(/\*\*(.*?)\*\*/g, "$1").replace(/`([^`]*)`/g, "$1") : "";
  const images = attachments.filter((attachment): attachment is ImageAttachment => attachment.kind === "image");
  const files = attachments.filter((attachment) => attachment.kind !== "image");
  const showTrailing = compact || !isWeb || hovered;
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "flex-end", gap: 10, ...(isWeb ? ({ userSelect: "text" } as object) : {}) }}>
      {/* On web a Pressable tracks hover for the timestamp row; phones always show it. */}
      <HoverArea onHover={setHovered} style={{ flex: 1, minWidth: 0, maxWidth: "88%", alignItems: "flex-end", cursor: "auto" }}>
        <View
          style={{
            backgroundColor: nativeTokens(colors).surface3,
            borderRadius: 14,
            paddingHorizontal: 14,
            paddingVertical: 12,
            minWidth: 0,
            flexShrink: 1,
          }}
        >
          {images.length > 0 ? (
            <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap", marginBottom: hasText || files.length > 0 ? 8 : 0 }}>
              {images.map((image) => (
                <Pressable key={image.id} accessibilityRole="button" accessibilityLabel={t("Open image")} onPress={() => setLightbox(image)}>
                  <AttachmentPill colors={colors} attachment={image} />
                </Pressable>
              ))}
            </View>
          ) : null}
          {files.length > 0 ? (
            <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap", marginBottom: hasText ? 8 : 0 }}>
              {files.map((file) => (
                <AttachmentPill key={file.id} colors={colors} attachment={file} />
              ))}
            </View>
          ) : null}
          {quoted ? (
            <View style={{ marginBottom: bodyText.trim() ? 10 : 0, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 8, borderLeftWidth: 3, borderLeftColor: colors.accent, backgroundColor: colors.surface2 }}>
              <Text style={{ fontSize: ui(11), fontWeight: "600", color: colors.foregroundMuted }}>{quoted.label}</Text>
              <Text numberOfLines={4} style={{ marginTop: 2, fontSize: ui(12), lineHeight: 17, color: colors.foregroundMuted }}>{quoteText}</Text>
            </View>
          ) : null}
          {bodyText.trim() ? (
            <Text selectable style={{ color: colors.foreground, fontSize: content(), lineHeight: contentLine(), ...(isWeb ? ({ overflowWrap: "anywhere" } as object) : {}) }}>
              {cardReply && !showOriginal ? cardReply : bodyText}
            </Text>
          ) : null}
          {cardReply ? <Pressable accessibilityRole="button" accessibilityLabel={showOriginal ? t("Show readable answer") : t("Show original response")} accessibilityState={{ expanded: showOriginal }} aria-expanded={showOriginal} onPress={() => setShowOriginal((value) => !value)} style={{ alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 5, paddingTop: 12, minHeight: 36 }}><Icon name={showOriginal ? "ChevronUp" : "Code"} size={13} color={colors.foregroundMuted} /><Text style={{ color: colors.foregroundMuted, fontSize: ui(12) }}>{showOriginal ? t("Show readable answer") : t("Show original response")}</Text></Pressable> : null}
        </View>
        {hasText || actions ? (
          <View pointerEvents={showTrailing ? "auto" : "none"} style={{ alignSelf: "flex-end", flexDirection: "row", alignItems: "center", height: compact ? 44 : 24, gap: compact ? 0 : 8, marginTop: 8, opacity: showTrailing ? 1 : 0 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: METADATA_SIZE }}>{formatMessageTimestamp(new Date(timestamp))}</Text>
            {actions}
          </View>
        ) : null}
      </HoverArea>
      <View style={{ paddingTop: 2 }}><UserAvatar size={28} /></View>
      {lightbox ? <Lightbox colors={colors} image={lightbox} onClose={() => setLightbox(null)} /> : null}
    </View>
  );
});

function HoverArea({ onHover, style, children }: { onHover(hovered: boolean): void; style: object; children: ReactNode }) {
  if (!isWeb) return <View style={style}>{children}</View>;
  return (
    <Pressable onHoverIn={() => onHover(true)} onHoverOut={() => onHover(false)} onFocus={() => onHover(true)} onBlur={() => onHover(false)} style={style}>
      {children}
    </Pressable>
  );
}

/** Paseo's AttachmentLightbox, as the SDK's sheet: the image at its own aspect ratio. */
function Lightbox({ colors, image, onClose }: { colors: Colors; image: ImageAttachment; onClose(): void }) {
  const uri = `data:${image.mimeType};base64,${image.data}`;
  const [ratio, setRatio] = useState<number | null>(null);
  useEffect(() => {
    Image.getSize(
      uri,
      (width, height) => height > 0 && setRatio(width / height),
      () => setRatio(null),
    );
  }, [uri]);
  return (
    <Modal title={image.name} open onOpenChange={(open) => !open && onClose()}>
      <Modal.Content contentContainerStyle={{ padding: 0, gap: 0 }}>
        <View style={{ backgroundColor: colors.surface0, alignItems: "center", justifyContent: "center" }}>
          <Image accessibilityLabel={image.name} source={{ uri }} resizeMode="contain" style={ratio ? { width: "100%", aspectRatio: ratio, maxHeight: 720 } : { width: "100%", height: 360 }} />
        </View>
      </Modal.Content>
    </Modal>
  );
}

// ---------------------------------------------------------------- assistant

const AssistantMessage = memo(function AssistantMessage({ colors, text, phase, compactBottom, plain = false, author, actions }: { colors: Colors; text: string; phase: "streaming" | "complete"; compactBottom: boolean; plain?: boolean; author?: { name: string; avatar: BotAvatar }; actions?: ReactNode }) {
  const capped = useMemo(() => capMessageForRender(text), [text]);
  const revealed = useRevealedText(capped.text, phase);
  const bytes = useMemo(() => (capped.capped && phase === "complete" ? utf8ByteLength(text) : null), [capped.capped, phase, text]);
  const body = (
    <>
      <Markdown text={revealed} />
      {bytes !== null ? <Text style={{ marginTop: 12, fontSize: ui(14), fontStyle: "italic", color: colors.foregroundMuted }}>{t("This message was capped ({{bytes}} bytes).", { bytes })}</Text> : null}
    </>
  );
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10, paddingTop: plain ? 12 : 8, paddingBottom: compactBottom ? 0 : 12, ...(isWeb ? ({ userSelect: "text" } as object) : {}) }}>
      {!plain && author ? <View style={{ paddingTop: 2 }}><Avatar avatar={author.avatar} size={28} /></View> : null}
      <View style={{ flex: 1, minWidth: 0, alignItems: "flex-start" }}>
        {!plain && author ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingBottom: 6 }}>
            <Text style={{ fontSize: ui(12), fontWeight: "600", color: colors.foreground }}>{author.name}</Text>
          </View>
        ) : null}
        {plain ? body : (
          <View style={{ maxWidth: "88%", backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border, borderRadius: 14, paddingHorizontal: 14, paddingVertical: 12 }}>
            {body}
          </View>
        )}
        {actions ? <View style={{ flexDirection: "row", alignItems: "center", gap: 4, marginTop: 6, marginLeft: 4 }}>{actions}</View> : null}
      </View>
    </View>
  );
});

const SpeakMessage = memo(function SpeakMessage({ colors, text }: { colors: Colors; text: string }) {
  return (
    <View style={{ paddingVertical: 12 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 8 }}>
        <Icon name="MicVocal" size={12} color={colors.foregroundMuted} />
        <Text style={{ fontSize: ui(14), color: colors.foregroundMuted }}>{t("Spoke")}</Text>
      </View>
      <Text selectable style={{ fontSize: content(), lineHeight: Math.round(content() * 1.4), color: colors.foreground }}>
        {text}
      </Text>
    </View>
  );
});

// ---------------------------------------------------------------- tool calls

interface ToolCallRowProps {
  colors: Colors;
  compact: boolean;
  cwd?: string;
  name: string;
  status: ToolCallStatus;
  error: unknown;
  detail: ToolCallDetail;
  metadata?: Record<string, unknown>;
  maxDetailHeight?: number;
}

/** Paseo's ToolCall: an expandable badge inline on desktop, a sheet on phones, a plan card for plans. */
const ToolCallRow = memo(function ToolCallRow({ colors, compact, cwd, name, status, error, detail, metadata, maxDetailHeight = 400 }: ToolCallRowProps) {
  const [expanded, setExpanded] = useState(false);
  const [sheet, setSheet] = useState(false);
  const sources = useMemo(() => status === "completed" ? extractToolSources(detail, name) : [], [detail, name, status]);
  const presentation = useMemo(() => buildToolCallPresentation({ name, status, error: error ?? null, detail, metadata, cwd }), [name, status, error, detail, metadata, cwd]);
  const toggle = useCallback(() => (compact ? setSheet(true) : setExpanded((value) => !value)), [compact]);
  const renderDetails = useCallback(
    () => <ToolCallDetailsContent colors={colors} toolName={name} detail={detail} errorText={presentation.errorText} maxHeight={maxDetailHeight} showLoadingSkeleton={presentation.isLoadingDetails} />,
    [colors, name, detail, presentation.errorText, presentation.isLoadingDetails, maxDetailHeight],
  );

  if (presentation.isPlan && detail.type === "plan") return <PlanCard colors={colors} text={detail.text} outcome={presentation.planOutcome} />;

  return (
    <>
      <ExpandableBadge
        colors={colors}
        label={presentation.displayName}
        secondaryLabel={presentation.summary}
        icon={presentation.icon}
        compact={compact}
        isExpanded={!compact && expanded}
        onToggle={presentation.canOpenDetails ? toggle : undefined}
        renderDetails={presentation.canOpenDetails && !compact ? renderDetails : undefined}
        isLoading={status === "running"}
        isError={status === "failed"}
      />
      {sources.length ? <SourceCards colors={colors} sources={sources} /> : null}
      {sheet ? (
        <Modal title={presentation.displayName} icon={<Icon name={presentation.icon} size={20} color={colors.foreground} />} open onOpenChange={(open) => !open && setSheet(false)}>
          <Modal.Content style={{ backgroundColor: colors.surface2 }} contentContainerStyle={{ padding: 0, gap: 0, flexGrow: 1 }}>
            <ToolCallDetailsContent colors={colors} toolName={name} detail={detail} errorText={presentation.errorText} fillAvailableHeight showLoadingSkeleton={presentation.isLoadingDetails} />
          </Modal.Content>
        </Modal>
      ) : null}
    </>
  );
});

function ToolActivityGroup({ row, context }: { row: Extract<StreamRow, { kind: "tool-group" }>; context: RowContext }) {
  const [expanded, setExpanded] = useState(false);
  const { colors } = context;
  const labels = [...new Set(row.tools.map((tool) => buildToolCallPresentation({ ...tool, cwd: context.cwd }).displayName))].slice(0, 3);
  return (
    <View style={{ paddingVertical: 4, gap: expanded ? 6 : 0 }}>
      <Pressable accessibilityRole="button" accessibilityLabel={`${t(row.tools.length === 1 ? "1 completed step" : "{{count}} completed steps", { count: row.tools.length })}: ${labels.join(", ")}`} accessibilityState={{ expanded }} onPress={() => setExpanded((value) => !value)} style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 36 }}>
        <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
        <Icon name="ListChecks" size={15} color={colors.foregroundMuted} />
        <Text style={{ fontSize: ui(13), color: colors.foregroundMuted }}>{t(row.tools.length === 1 ? "1 completed step" : "{{count}} completed steps", { count: row.tools.length })}</Text>
        <Text numberOfLines={1} style={{ flex: 1, fontSize: ui(12), color: colors.foregroundMuted }}>{labels.join(" · ")}</Text>
      </Pressable>
      {expanded ? <View style={{ marginLeft: 7, paddingLeft: 16, borderLeftWidth: 1, borderLeftColor: colors.border }}>{row.tools.map((tool) => <RowContent key={tool.key} row={tool} context={context} compactBottom={false} />)}</View> : null}
    </View>
  );
}

/** A reply's thoughts and tool steps behind one summary; open when the setting asks for it. */
function ProcessRow({ row, context }: { row: Extract<StreamRow, { kind: "process" }>; context: RowContext }) {
  const [expanded, setExpanded] = useState(context.expandProcess ?? false);
  useEffect(() => setExpanded(context.expandProcess ?? false), [context.expandProcess]);
  const colors = context.colors;
  const steps = row.rows.flatMap((step) => (step.kind === "tool-group" ? step.tools : [step]));
  return (
    <View style={{ paddingVertical: 4, gap: expanded ? 6 : 0 }}>
      <Pressable accessibilityRole="button" accessibilityLabel={expanded ? t("Collapse process") : t("Expand process")} accessibilityState={{ expanded }} onPress={() => setExpanded((value) => !value)} style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 36 }}>
        <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
        <Icon name="ListChecks" size={15} color={colors.foregroundMuted} />
        <Text style={{ fontSize: ui(13), color: colors.foregroundMuted }}>{t(steps.length === 1 ? "Execution process · 1 step" : "Execution process · {{count}} steps", { count: steps.length })}</Text>
      </Pressable>
      {expanded ? <View style={{ marginLeft: 7, paddingLeft: 16, borderLeftWidth: 1, borderLeftColor: colors.border }}>{steps.map((step) => <RowContent key={step.key} row={step} context={context} compactBottom={false} />)}</View> : null}
    </View>
  );
}

/** Reasoning renders as Paseo's "Thinking" tool call, paced like assistant text. */
const ThoughtRow = memo(function ThoughtRow({ colors, compact, text, loading }: { colors: Colors; compact: boolean; text: string; loading: boolean }) {
  const revealed = useRevealedText(text, loading ? "streaming" : "complete");
  const detail = useMemo<ToolCallDetail>(() => ({ type: "unknown", input: revealed, output: null }), [revealed]);
  return <ToolCallRow colors={colors} compact={compact} name="thinking" status={loading ? "running" : "completed"} error={null} detail={detail} />;
});

// ---------------------------------------------------------------- tasks

const ACTIVITY_ICONS: Record<TaskActivity["type"], string> = { created: "SquareCheck", added: "Plus", started: "CircleDot", completed: "Check" };
const ACTIVITY_LABELS: Record<Exclude<TaskActivity["type"], "created">, string> = { added: "Added", started: "Started", completed: "Completed" };

/** Paseo's TodoListCard: one badge per change to the task list, expanding to the list. */
const TodoListCard = memo(function TodoListCard({ colors, items, activity }: { colors: Colors; items: TaskEntry[]; activity: TaskActivity }) {
  const [expanded, setExpanded] = useState(false);
  const label = activity.type === "created" ? t("Created {{count}} tasks", { count: activity.count }) : t(ACTIVITY_LABELS[activity.type]);
  const secondary = activity.type === "created" ? undefined : activity.task;
  const renderDetails = useCallback(
    () => (
      <View style={{ padding: 8 }}>
        <View style={{ gap: 4 }}>
          {items.length === 0 ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: ui(14) }}>{t("No tasks yet.")}</Text>
          ) : (
            items.map((task, index) => <TaskListRow key={task.id ?? `${index}:${task.text}`} colors={colors} task={task} />)
          )}
        </View>
      </View>
    ),
    [colors, items],
  );
  return <ExpandableBadge colors={colors} label={label} secondaryLabel={secondary} icon={ACTIVITY_ICONS[activity.type]} isExpanded={expanded} onToggle={() => setExpanded((value) => !value)} renderDetails={renderDetails} />;
});

/** Paseo's TaskListRow: Circle / CircleDot / CircleCheck 16, finished tasks struck through. */
function TaskListRow({ colors, task }: { colors: Colors; task: TaskEntry }) {
  const tokens = nativeTokens(colors);
  const completed = task.completed || task.status === "completed";
  const running = !completed && task.status === "in_progress";
  const text = running && task.activeForm ? task.activeForm : task.text;
  return (
    <View accessibilityLabel={text} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Icon name={completed ? "CircleCheck" : running ? "CircleDot" : "Circle"} size={16} color={running ? tokens.statusTextRunning : tokens.foregroundExtraMuted} />
      <Text
        numberOfLines={1}
        style={{
          flexGrow: 1,
          flexShrink: 1,
          minWidth: 0,
          fontSize: ui(14),
          color: completed ? tokens.foregroundExtraMuted : running ? colors.foreground : colors.foregroundMuted,
          ...(completed ? { textDecorationLine: "line-through" as const } : {}),
        }}
      >
        {text}
      </Text>
    </View>
  );
}

// ---------------------------------------------------------------- notices

const Notification = memo(function Notification({ colors, level, message }: { colors: Colors; level: "info" | "warning" | "error"; message: string }) {
  const style =
    level === "warning"
      ? { background: withAlpha(colors.statusWarning, 0.12), icon: "TriangleAlert", tint: colors.statusWarning }
      : level === "error"
        ? { background: withAlpha(colors.statusDanger, 0.12), icon: "CircleX", tint: colors.statusDanger }
        : { background: withAlpha(colors.accent, 0.1), icon: "Info", tint: colors.accent };
  return (
    <View style={{ borderRadius: 6, overflow: "hidden", backgroundColor: style.background }}>
      <View style={{ paddingHorizontal: 12, paddingVertical: 10 }}>
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
          <View style={{ flexShrink: 0, height: 20, justifyContent: "center" }}>
            <Icon name={style.icon} size={16} color={style.tint} />
          </View>
          <View style={{ flex: 1 }}>
            <Text selectable style={{ color: colors.foreground, fontSize: ui(14), lineHeight: 20 }}>
              {message}
            </Text>
          </View>
        </View>
      </View>
    </View>
  );
});

function compactionLabel(status: "loading" | "completed", trigger?: "auto" | "manual", preTokens?: number): string {
  if (status === "loading") return t("Compacting...");
  if (trigger === "auto") return t("Context automatically compacted");
  if (trigger === "manual") return t("Context manually compacted");
  if (preTokens) return t("Context compacted ({{count}}K tokens)", { count: Math.round(preTokens / 1000) });
  return t("Context compacted");
}

const CompactionMarker = memo(function CompactionMarker({ colors, status, trigger, preTokens }: { colors: Colors; status: "loading" | "completed"; trigger?: "auto" | "manual"; preTokens?: number }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", paddingVertical: 12, paddingHorizontal: 16, gap: 8 }}>
      <View style={{ flex: 1, height: 1, backgroundColor: colors.border }} />
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        {status === "loading" ? <Spinner color={colors.foregroundMuted} /> : <Icon name="Scissors" size={12} color={colors.foregroundMuted} />}
        <Text style={{ fontSize: METADATA_SIZE, color: colors.foregroundMuted }}>{compactionLabel(status, trigger, preTokens)}</Text>
      </View>
      <View style={{ flex: 1, height: 1, backgroundColor: colors.border }} />
    </View>
  );
});

// ---------------------------------------------------------------- turn footer

/** agent-stream/turn-footer.tsx TurnFooterRow + slot: 13 below the turn, 24 high, 32 below. */
function TurnFooterRow({ children }: { children: ReactNode }) {
  return (
    <View style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH, alignSelf: "center", paddingHorizontal: 8, marginTop: 13 }}>
      <View style={{ flexDirection: "row", alignItems: "center", alignSelf: "flex-start", minHeight: 24, paddingBottom: 32 }}>{children}</View>
    </View>
  );
}

/** Paseo's AssistantTurnFooter: copy, then "Worked for 2m 12s", swapping to the end time on hover or tap. */
export const CompletedTurnFooter = memo(function CompletedTurnFooter({ colors, footer, voice, compact = false }: { colors: Colors; footer: TurnFooterInfo; voice?: string | null; compact?: boolean }) {
  const [hovered, setHovered] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);
  const durationLabel = footer.durationMs !== null ? t("Worked for {{duration}}", { duration: formatDuration(footer.durationMs) }) : "";
  const timestampLabel = footer.completedAt !== null ? formatMessageTimestamp(new Date(footer.completedAt)) : "";
  const primary = durationLabel || timestampLabel;
  const canSwap = Boolean(durationLabel && timestampLabel);
  const showTimestamp = canSwap && (hovered || revealed);
  const press = () => {
    if (!canSwap) return;
    if (timer.current) clearTimeout(timer.current);
    setRevealed((value) => !value);
    timer.current = setTimeout(() => {
      setRevealed(false);
      timer.current = null;
    }, TIMESTAMP_REVEAL_MS);
  };
  const labelStyle = { color: colors.foregroundMuted, fontSize: METADATA_SIZE };
  return (
    <TurnFooterRow>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        {canSpeak && voice !== undefined && footer.copy ? <SpeakButton colors={colors} compact={compact} text={footer.copy} voice={voice} /> : null}
        {primary ? (
          <Pressable
            onPress={press}
            onHoverIn={() => setHovered(true)}
            onHoverOut={() => setHovered(false)}
            accessibilityRole={canSwap ? "button" : undefined}
            accessibilityLabel={canSwap ? `${durationLabel}, ended ${timestampLabel}` : primary}
          >
            <View style={{ position: "relative" }}>
              {/* Sizer keeps the width stable while the labels swap. */}
              <Text aria-hidden style={[labelStyle, { opacity: 0 }]}>
                {primary.length >= timestampLabel.length ? primary : timestampLabel}
              </Text>
              <Text style={[labelStyle, { position: "absolute", top: 0, left: 0 }]}>{showTimestamp ? timestampLabel : primary}</Text>
            </View>
          </Pressable>
        ) : null}
      </View>
    </TurnFooterRow>
  );
});

/** turn-footer.tsx WorkingIndicator: a 14pt loader and the live elapsed time of the running turn. */
export function WorkingIndicator({ colors, startedAt }: { colors: Colors; startedAt: string | null | undefined }) {
  const started = startedAt ? Date.parse(startedAt) : NaN;
  return (
    <TurnFooterRow>
      <View style={{ height: 24, flexDirection: "row", alignItems: "center", justifyContent: "flex-start", gap: 12 }}>
        <View style={{ marginLeft: -2 }}>
          <Spinner color={colors.foreground} size={14} />
        </View>
        {Number.isFinite(started) ? <LiveElapsed colors={colors} startedAt={started} /> : null}
      </View>
    </TurnFooterRow>
  );
}

function LiveElapsed({ colors, startedAt }: { colors: Colors; startedAt: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const handle = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(handle);
  }, [startedAt]);
  return <Text style={{ color: colors.foregroundMuted, fontSize: METADATA_SIZE, fontVariant: ["tabular-nums"] }}>{formatDuration(Math.max(0, now - startedAt))}</Text>;
}
