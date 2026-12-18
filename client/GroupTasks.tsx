import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { Bot, GroupChat, GroupChatThread } from "../shared/bot";
import { GROUP_TASK_STATUSES, openTaskCount, type GroupTask, type GroupTaskStatus } from "../shared/group-tasks";
import { groupTaskCreateRpc, groupTaskDeleteRpc, groupTaskStartRpc, groupTaskUpdateRpc, groupTasksRpc } from "../shared/rpc";
import { newUuid } from "../shared/uuid";
import { Avatar } from "./Avatar";
import { Button, InputField, TextAreaField } from "./panel/controls";
import { confirmDialog, errorText, nativeTokens } from "./native";
import { ui } from "./typography";
import { t } from "./i18n";
import { useDeviceStorage } from "./chat/composer/storage";

type Colors = PluginTheme["colors"];

const STATUS_LABEL: Record<GroupTaskStatus, string> = {
  todo: "Todo",
  doing: "Doing",
  review: "Review",
  done: "Done",
  blocked: "Blocked",
};

function statusColor(colors: Colors, status: GroupTaskStatus): string {
  const tokens = nativeTokens(colors);
  switch (status) {
    case "doing": return tokens.statusDotRunning;
    case "review": return tokens.statusDotWarning;
    case "done": return tokens.statusDotSuccess;
    case "blocked": return tokens.statusDotDanger;
    case "todo": return colors.foregroundMuted;
  }
}

/** The room's task ledger, polled while the room is open so bot updates appear. */
export function useGroupTasks(roomId: string | null) {
  const list = useRpc(groupTasksRpc);
  return useQuery({
    queryKey: ["paseo-bot-chat", "group-tasks", roomId],
    queryFn: () => list(roomId ? { roomId } : {}),
    enabled: roomId !== null,
    refetchInterval: roomId ? 4000 : false,
  });
}

/** Shared by the header button and the panel: "1 open task" / "{{count}} open tasks". */
function openTaskCountText(count: number): string {
  return count === 1 ? t("1 open task") : t("{{count}} open tasks", { count });
}

export function TasksButton({ colors, count, onPress, compact = false }: { colors: Colors; count: number; onPress(): void; compact?: boolean }) {
  const shownCount = compact || count > 0 ? String(count) : "";
  const accessibilityLabel = `${t("Tasks")} · ${openTaskCountText(count)}`;
  const label = (
    <>
      <Icon name="ListChecks" size={compact ? 15 : 13} color={colors.foregroundMuted} />
      {shownCount ? <Text numberOfLines={1} style={{ fontSize: ui(compact ? 12.5 : 11), fontWeight: compact ? "600" : "400", color: colors.foregroundMuted }}>{shownCount}</Text> : null}
    </>
  );
  if (compact) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        onPress={onPress}
        style={({ pressed }) => ({ minWidth: 44, height: 44, paddingHorizontal: 2, flexShrink: 0, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.7 : 1 })}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4, height: 28, paddingHorizontal: 10, borderRadius: 999, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
          {label}
        </View>
      </Pressable>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      onPress={onPress}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 4, height: 24, paddingHorizontal: 8, borderRadius: 999, borderWidth: 1, borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface1 })}
    >
      {label}
    </Pressable>
  );
}

export function TaskStatusPill({ colors, status }: { colors: Colors; status: GroupTaskStatus }) {
  return (
    <View style={{ paddingVertical: 2, paddingHorizontal: 7, borderRadius: 999, backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.border }}>
      <Text style={{ fontSize: ui(10.5), fontWeight: "600", color: statusColor(colors, status) }}>{t(STATUS_LABEL[status])}</Text>
    </View>
  );
}

interface PanelProps {
  colors: Colors;
  room: GroupChat;
  sourceThread: GroupChatThread;
  bots: readonly Bot[];
  tasks: readonly GroupTask[];
  loading: boolean;
  error?: string | null;
  onClose(): void;
  onOpenThread(threadId: string): void;
  /** Creates the task's topic (and points the task at it); returns its id. */
  ensureTaskThread(task: GroupTask): Promise<string | null>;
  onPreserveTaskThreads(task: GroupTask): Promise<boolean>;
  onChanged(): void;
}

export function TasksPanel({ colors, room, sourceThread, bots, tasks, loading, error, onClose, onOpenThread, ensureTaskThread, onPreserveTaskThreads, onChanged }: PanelProps) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const create = useRpc(groupTaskCreateRpc);
  const update = useRpc(groupTaskUpdateRpc);
  const start = useRpc(groupTaskStartRpc);
  const remove = useRpc(groupTaskDeleteRpc);
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [brief, setBrief] = useState("");
  const members = room.members.flatMap((member) => {
    const bot = bots.find((entry) => entry.id === member.botId);
    return bot && !bot.archived ? [bot] : [];
  });
  const [assignee, setAssignee] = useState<string>(members[0]?.id ?? "");
  const [busy, setBusy] = useState(false);
  const storage = useDeviceStorage();
  const requestKeys = useRef(new Map<string, { signature: string; key: Promise<string> }>());
  const requestKey = (slot: string, signature: string): Promise<string> => {
    const existing = requestKeys.current.get(slot);
    if (existing?.signature === signature) return existing.key;
    const key = (async () => {
      const raw = storage.readItemSync(slot) ?? await storage.readItem(slot).catch(() => null);
      try {
        const saved = raw ? JSON.parse(raw) as { signature?: unknown; key?: unknown } : null;
        if (saved?.signature === signature && typeof saved.key === "string" && saved.key) return saved.key;
      } catch {
        // An unreadable pending request can be replaced.
      }
      const next = newUuid();
      const value = JSON.stringify({ signature, key: next });
      storage.writeItemSync(slot, value);
      await storage.writeItem(slot, value).catch(() => {});
      return next;
    })();
    requestKeys.current.set(slot, { signature, key });
    return key;
  };
  const clearRequest = (slot: string) => {
    requestKeys.current.delete(slot);
    storage.writeItemSync(slot, "");
    void storage.writeItem(slot, "").catch(() => {});
  };
  const source = () => ({ sourceThreadId: sourceThread.id, sourceAgentId: sourceThread.members.find((member) => member.agentId)?.agentId ?? null });
  const refresh = () => {
    onChanged();
    void queryClient.invalidateQueries({ queryKey: ["paseo-bot-chat", "group-tasks"] });
  };
  const cacheTask = (task: GroupTask) => queryClient.setQueryData<{ tasks: GroupTask[] }>(["paseo-bot-chat", "group-tasks", "all"], (current) => ({ tasks: [...(current?.tasks ?? []).filter((entry) => entry.id !== task.id), task] }));

  const openTask = async (task: GroupTask) => {
    // The ledger's threadId is authoritative, even when the room projection has
    // not caught up yet; never mint a second topic for it.
    const threadId = task.threadId ?? await ensureTaskThread(task);
    if (!threadId) return;
    onOpenThread(threadId);
    onClose();
  };

  const submit = async (startNow: boolean) => {
    if (!title.trim() || !assignee) {
      toast.error(t("Enter a title and pick a member."));
      return;
    }
    setBusy(true);
    try {
      const slot = `@paseo-bot-chat:task-create:${room.id}`;
      const origin = source();
      const key = startNow ? await requestKey(slot, JSON.stringify([title.trim(), brief.trim(), assignee, origin])) : null;
      const { task } = await create({ roomId: room.id, title: title.trim(), brief: brief.trim() || undefined, assigneeBotId: assignee, ...(key ? { start: { requestKey: key, ...origin } } : {}) });
      const threadId = startNow ? task.threadId : await ensureTaskThread(task);
      if (startNow) cacheTask(task);
      if (startNow) clearRequest(slot);
      refresh();
      onClose();
      if (threadId) onOpenThread(threadId);
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  const startTask = async (task: GroupTask) => {
    const slot = `@paseo-bot-chat:task-start:${room.id}:${task.id}`;
    const origin = source();
    try {
      const key = await requestKey(slot, JSON.stringify([task.assigneeBotId, origin]));
      const { task: started } = await start({ id: task.id, requestKey: key, ...origin });
      clearRequest(slot);
      cacheTask(started);
      refresh();
      if (started.threadId) { onOpenThread(started.threadId); onClose(); }
    } catch (error) {
      toast.error(errorText(error));
    }
  };

  const changeStatus = async (task: GroupTask, status: GroupTaskStatus) => {
    try {
      await update({ id: task.id, status });
      refresh();
    } catch (error) {
      toast.error(errorText(error));
    }
  };

  const deleteTask = async (task: GroupTask) => {
    const confirmed = await confirmDialog({ title: t("Delete task?"), message: t("Delete \"{{title}}\" from the ledger? Its task topic stays in the room.", { title: task.title }), confirmLabel: t("Delete"), cancelLabel: t("Cancel"), destructive: true });
    if (!confirmed) return;
    try {
      if (!(await onPreserveTaskThreads(task))) throw new Error(t("Unable to save"));
      await remove({ id: task.id });
      refresh();
    } catch (error) {
      toast.error(errorText(error));
    }
  };

  const assignTask = async (task: GroupTask, botId: string) => {
    if (task.assigneeBotId === botId) return;
    if (task.threadId) {
      const confirmed = await confirmDialog({ title: t("Reassign task?"), message: t("Reassigning creates a new topic. The old topic stays in the room, and any running work continues until stopped."), confirmLabel: t("Reassign"), cancelLabel: t("Cancel") });
      if (!confirmed) return;
    }
    try {
      await update({ id: task.id, assigneeBotId: botId, ...(task.threadId ? { threadId: null } : {}) });
      refresh();
    } catch (error) {
      toast.error(errorText(error));
    }
  };

  const grouped = GROUP_TASK_STATUSES.map((status) => ({ status, tasks: tasks.filter((task) => task.status === status) })).filter((group) => group.tasks.length > 0);

  return (
    <Modal title={t("Tasks")} open onOpenChange={(open) => !open && onClose()}>
      <Modal.Content>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <Text style={{ flex: 1, minWidth: 0, fontSize: ui(13), color: colors.foregroundMuted }}>{openTaskCountText(openTaskCount(tasks))}</Text>
          <Button colors={colors} label={t("New task")} icon="Plus" variant={creating ? "ghost" : "secondary"} disabled={!!error} onPress={() => setCreating((value) => !value)} />
        </View>
        {error ? <Text accessibilityRole="alert" style={{ fontSize: ui(12), color: colors.statusDanger }}>{t("Couldn't read tasks: {{error}}", { error })}</Text> : null}
        {creating ? (
          <View style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 12, backgroundColor: colors.surface1, overflow: "hidden" }}>
            <InputField colors={colors} label={t("Task title")} initialValue={title} onChangeText={setTitle} autoFocus />
            <View style={{ height: 1, backgroundColor: colors.border }} />
            <TextAreaField colors={colors} label={t("Brief")} value={brief} onChangeText={setBrief} minHeight={72} />
            <View style={{ height: 1, backgroundColor: colors.border }} />
            <View style={{ padding: 16, gap: 10 }}>
              <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{t("Assignee")}</Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                {members.map((bot) => {
                  const selected = bot.id === assignee;
                  return (
                    <Pressable key={bot.id} accessibilityRole="button" accessibilityState={{ selected }} onPress={() => setAssignee(bot.id)} style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 4, paddingHorizontal: 8, borderRadius: 999, borderWidth: 1, borderColor: selected ? colors.accent : colors.border, backgroundColor: colors.surface2 }}>
                      <Avatar avatar={bot.avatar} size={20} />
                      <Text style={{ fontSize: ui(12), color: colors.foreground }}>{bot.name}</Text>
                    </Pressable>
                  );
                })}
              </View>
              {members.length === 0 ? <Text style={{ fontSize: ui(12), color: colors.statusDanger }}>{t("This room has no available bots to assign.")}</Text> : null}
              <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
                <Button colors={colors} label={t("Cancel")} variant="ghost" onPress={() => setCreating(false)} />
                <Button colors={colors} label={t("Create task")} variant="secondary" onPress={() => void submit(false)} loading={busy} disabled={members.length === 0} />
                <Button colors={colors} label={t("Create and start")} variant="default" onPress={() => void submit(true)} loading={busy} disabled={members.length === 0} />
              </View>
            </View>
          </View>
        ) : null}
        {loading ? <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{t("Loading…")}</Text> : null}
        {!loading && tasks.length === 0 ? (
          <Text style={{ fontSize: ui(13), color: colors.foregroundMuted, lineHeight: 20 }}>{t("Create a task to give one bot its own topic and a status in this room.")}</Text>
        ) : null}
        {grouped.map((group) => (
          <View key={group.status} style={{ gap: 6 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text style={{ fontSize: ui(10.5), letterSpacing: 0.8, fontWeight: "600", color: statusColor(colors, group.status) }}>{t(STATUS_LABEL[group.status]).toLocaleUpperCase()}</Text>
              <Text style={{ fontSize: ui(11), color: colors.foregroundMuted }}>{group.tasks.length}</Text>
            </View>
            {group.tasks.map((task) => {
              const owner = task.assigneeBotId ? bots.find((bot) => bot.id === task.assigneeBotId) : null;
              const note = task.notes.at(-1);
              const origin = room.threads.find((thread) => thread.id === task.runs.at(-1)?.sourceThreadId);
              return <TaskRow key={task.id} colors={colors} task={task} owner={owner ?? null} members={members} note={note?.text ?? task.brief ?? null} sourceTitle={origin?.title ?? null} onOpenSource={origin ? () => { onOpenThread(origin.id); onClose(); } : undefined} onOpen={() => void openTask(task)} onStart={() => void startTask(task)} onStatus={(status) => void changeStatus(task, status)} onAssign={(botId) => void assignTask(task, botId)} onDelete={() => void deleteTask(task)} />;
            })}
          </View>
        ))}
      </Modal.Content>
    </Modal>
  );
}

function TaskRow({ colors, task, owner, members, note, sourceTitle, onOpenSource, onOpen, onStart, onStatus, onAssign, onDelete }: { colors: Colors; task: GroupTask; owner: Bot | null; members: readonly Bot[]; note: string | null; sourceTitle: string | null; onOpenSource?: () => void; onOpen(): void; onStart(): void; onStatus(status: GroupTaskStatus): void; onAssign(botId: string): void; onDelete(): void }) {
  const [open, setOpen] = useState<"status" | "assign" | null>(null);
  const ownerLabel = owner ? (owner.archived ? `${owner.name} · ${t("Unavailable")}` : owner.name) : task.assigneeBotId ? t("Unavailable") : t("Unassigned");
  const run = task.runs.at(-1);
  const runOwner = run && run.assigneeBotId !== task.assigneeBotId ? members.find((member) => member.id === run.assigneeBotId)?.name : null;
  const runLabel = run ? { queued: "Queued", starting: "Starting", running: "Running", permission: "Waiting for permission", finished: "Result ready", failed: "Failed", canceled: "Stopped" }[run.state] : null;
  const active = !!run && run.assigneeBotId === task.assigneeBotId && ["queued", "starting", "running", "permission"].includes(run.state);
  return (
    <View style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 12, backgroundColor: colors.surface1, overflow: "hidden" }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingTop: 12 }}>
        <Pressable accessibilityRole="button" accessibilityLabel={t("Task status")} onPress={() => setOpen(open === "status" ? null : "status")} style={{ paddingVertical: 2, paddingHorizontal: 7, borderRadius: 999, backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.border }}>
          <Text style={{ fontSize: ui(10.5), fontWeight: "600", color: statusColor(colors, task.status) }}>{t(STATUS_LABEL[task.status])}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={task.title} onPress={onOpen} style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={2} style={{ flex: 1, minWidth: 0, fontSize: ui(13.5), fontWeight: "600", color: colors.foreground }}>{task.title}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={t("Delete task")} onPress={onDelete} hitSlop={8} style={({ pressed }) => ({ padding: 4, borderRadius: 6, backgroundColor: pressed ? colors.surface2 : "transparent" })}>
          <Icon name="Trash2" size={14} color={colors.foregroundMuted} />
        </Pressable>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 12, paddingTop: 8 }}>
        <Pressable accessibilityRole="button" accessibilityLabel={task.title} onPress={onOpen} style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
          {owner ? <Avatar avatar={owner.avatar} size={18} /> : null}
          <Text numberOfLines={1} style={{ minWidth: 0, fontSize: ui(11.5), color: colors.foregroundMuted }}>{ownerLabel}{task.threadId ? "" : ` · ${t("No topic yet")}`}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={t("Reassign")} onPress={() => setOpen(open === "assign" ? null : "assign")} style={({ pressed }) => ({ padding: 3, borderRadius: 6, backgroundColor: pressed ? colors.surface2 : "transparent" })}>
          <Icon name={open === "assign" ? "ChevronUp" : "ChevronDown"} size={12} color={colors.foregroundMuted} />
        </Pressable>
      </View>
      {open === "status" ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, paddingHorizontal: 12, paddingTop: 8 }}>
          {GROUP_TASK_STATUSES.map((status) => (
            <Pressable key={status} accessibilityRole="button" onPress={() => { setOpen(null); onStatus(status); }} style={{ paddingVertical: 3, paddingHorizontal: 8, borderRadius: 999, borderWidth: 1, borderColor: status === task.status ? colors.accent : colors.border, backgroundColor: colors.surface2 }}>
              <Text style={{ fontSize: ui(10.5), color: statusColor(colors, status) }}>{t(STATUS_LABEL[status])}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      {open === "assign" ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, paddingHorizontal: 12, paddingTop: 8 }}>
          {members.map((bot) => (
            <Pressable key={bot.id} accessibilityRole="button" onPress={() => { setOpen(null); onAssign(bot.id); }} style={{ flexDirection: "row", alignItems: "center", gap: 5, paddingVertical: 3, paddingHorizontal: 8, borderRadius: 999, borderWidth: 1, borderColor: bot.id === task.assigneeBotId ? colors.accent : colors.border, backgroundColor: colors.surface2 }}>
              <Avatar avatar={bot.avatar} size={16} />
              <Text style={{ fontSize: ui(10.5), color: colors.foreground }}>{bot.name}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      {runLabel ? <Text style={{ paddingHorizontal: 12, paddingTop: 8, fontSize: ui(11.5), color: colors.foregroundMuted }}>{t(runLabel)}</Text> : null}
      {runOwner ? <Text style={{ paddingHorizontal: 12, paddingTop: 4, fontSize: ui(11.5), color: colors.foregroundMuted }}>{t("Previous run by {{name}}", { name: runOwner })}</Text> : null}
      {run?.result || run?.error ? <Text numberOfLines={3} style={{ paddingHorizontal: 12, paddingTop: 6, fontSize: ui(11.5), color: run.error ? colors.statusDanger : colors.foreground }}>{run.error ?? run.result}</Text> : null}
      {run?.deliveryError ? <Text numberOfLines={2} style={{ paddingHorizontal: 12, paddingTop: 6, fontSize: ui(11.5), color: colors.statusDanger }}>{t("Couldn't update the source topic: {{error}}", { error: run.deliveryError })}</Text> : null}
      {run?.sourceThreadId && run.noticeVersion > run.deliveredVersion ? <Text style={{ paddingHorizontal: 12, paddingTop: 4, fontSize: ui(11.5), color: colors.foregroundMuted }}>{t("Waiting to update the source topic")}</Text> : null}
      {onOpenSource ? <Pressable accessibilityRole="button" accessibilityLabel={t("Open source topic")} onPress={onOpenSource} style={{ alignSelf: "flex-start", paddingHorizontal: 12, paddingTop: 8 }}><Text style={{ fontSize: ui(11.5), color: colors.accent }}>{t("Source: {{title}}", { title: sourceTitle || t("Untitled topic") })}</Text></Pressable> : null}
      {!active && task.assigneeBotId ? <View style={{ paddingHorizontal: 12, paddingTop: 8, alignItems: "flex-start" }}><Button colors={colors} label={t("Start task")} variant="secondary" onPress={onStart} /></View> : null}
      <Pressable accessibilityRole="button" accessibilityLabel={task.title} onPress={onOpen} style={({ pressed }) => ({ paddingHorizontal: 12, paddingTop: note ? 6 : 0, paddingBottom: 12, backgroundColor: pressed ? colors.surface2 : "transparent" })}>
        {note ? <Text numberOfLines={2} style={{ fontSize: ui(11.5), color: colors.foregroundMuted }}>{note}</Text> : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end" }}><Icon name="ChevronRight" size={14} color={colors.foregroundMuted} /></View>
      </Pressable>
    </View>
  );
}
