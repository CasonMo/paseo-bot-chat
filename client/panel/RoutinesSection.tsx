import { useRpc } from "@getpaseo/plugin/client";
import { copyText, Modal, SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useRef, useState } from "react";
import { View } from "react-native";
import { newRoutineId, type Bot, type Routine, type RoutineSchedule } from "../../shared/bot";
import { displayTitle, ROUTINE_LABEL } from "../../shared/chat";
import { CRON_PRESETS, describeCron, formatLocalDateTime, nextRun, parseLocalDateTime, scheduleToCron, upcomingRuns, validateCron, localTimeZone, validTimeZone } from "../../shared/routines";
import { routineCancelRunRpc, routineRunNowRpc, routineStatusRpc, routineWebhookRpc, type RoutineRun } from "../../shared/rpc";
import { useBotChats, useBotHost, type BotHost } from "../data";
import { confirmDialog, errorText } from "../native";
import { useMenu } from "../ui/Menu";
import { Alert, type BadgeVariant, Button, CardNote, DrillRow, InputField, KebabButton, PressableRow, RowText, SectionLink, SheetFooter, StatusBadge, TextAreaField } from "./controls";
import type { PanelProps } from "./BotPanel";
import { RoutineStopRequests, routineStopNotice, visibleRoutineRuns } from "./routine-runs";
import { describeScheduleText, relativeTimeText, t } from "../i18n";

type Colors = PanelProps["colors"];

// Routines follow Paseo's Schedules (components/schedules/*): a card of rows with a status
// badge and a kebab (Edit, Pause/Resume, Run now, Delete), and a sheet form with a cadence
// preset + cron field. Runs happen on the host that stores the bot (server/scheduler.ts).

/** Paseo's formatNextRun (utils/schedule-format.ts): "soon", "in 12m", "in 3h", "in 2d". */
function formatNextRun(next: Date, now: number = Date.now()): string {
  const diff = next.getTime() - now;
  if (diff < 60_000) return t("soon");
  if (diff < 3_600_000) return t("in {{count}}m", { count: Math.round(diff / 60_000) });
  if (diff < 86_400_000) return t("in {{count}}h", { count: Math.round(diff / 3_600_000) });
  return t("in {{count}}d", { count: Math.round(diff / 86_400_000) });
}

function routineState(routine: Routine, next: Date | null): { label: string; variant: BadgeVariant } {
  if (!routine.enabled) return { label: t("Paused"), variant: "muted" };
  // A webhook routine has no next time but stays ready to run.
  if (!next && routine.schedule.kind !== "webhook") return { label: t("Finished"), variant: "muted" };
  return { label: t("Active"), variant: "success" };
}

/** Cadence → history → future, like Paseo's schedule rows; status stays on the badge. */
function routineMeta(routine: Routine, run: RoutineRun | undefined, next: Date | null): string {
  const parts = [describeScheduleText(routine.schedule)];
  const when = relativeTimeText(run?.startedAt);
  if (!run) parts.push(t("Never run"));
  else if (run.status === "failed") parts.push(t("Failed {{when}}: {{error}}", { when, error: run.error ?? t("unknown error") }));
  else if (run.status === "canceled") parts.push(t("Stopped {{when}}", { when }));
  else if (run.status === "skipped-busy") parts.push(t("Skipped {{when}}, still working", { when }));
  else if (run.status === "skipped-missed") parts.push(t("Missed {{when}}", { when }));
  else parts.push(t("Last run {{when}}", { when }));
  if (routine.enabled && next) parts.push(t("Next run {{when}}", { when: formatNextRun(next) }));
  return parts.join(" · ");
}

const ROUTINES_KEY = ["paseo-bot-chat", "routines"];
const UPCOMING = 6;
const UPCOMING_DAYS = 7;
const RECENT = 10;
const RUN_LABELS: Record<RoutineRun["status"], string> = { running: "Running", succeeded: "Done", failed: "Failed", canceled: "Stopped", "skipped-busy": "Skipped, still working", "skipped-missed": "Missed" };
const TRIGGER_LABELS: Record<RoutineRun["trigger"], string> = { schedule: "on schedule", manual: "run by you", webhook: "from its webhook" };

/** "Today 09:00", "Tomorrow 09:00" or "Mon, Sep 28 09:00". */
function runTime(at: Date, now: Date): string {
  const time = at.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  const day = new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const offset = Math.round((day - today) / 86_400_000);
  if (offset === 0) return t("Today {{time}}", { time });
  if (offset === 1) return t("Tomorrow {{time}}", { time });
  if (offset === -1) return t("Yesterday {{time}}", { time });
  return `${at.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })} ${time}`;
}

export function RoutinesSection({ colors, bot, localHost, onPatch, flush, onOpenChat }: PanelProps) {
  const host = useBotHost(bot.hostId, localHost);
  const status = useRpc(routineStatusRpc);
  const runNow = useRpc(routineRunNowRpc);
  const cancelRun = useRpc(routineCancelRunRpc);
  const webhook = useRpc(routineWebhookRpc);
  const toast = useToast();
  const menu = useMenu();
  const queryClient = useQueryClient();
  const [runs, setRuns] = useState(false);
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set());
  const [stopErrors, setStopErrors] = useState<Record<string, string>>({});
  const stopRequests = useRef(new RoutineStopRequests());
  const records = useQuery({ queryKey: [...ROUTINES_KEY, host.key], queryFn: () => status({}), refetchInterval: runs ? 3000 : 15_000, enabled: host.isLocal });
  const hostTimeZone = records.data?.timeZone ?? localTimeZone();
  const scheduleFor = (schedule: RoutineSchedule): RoutineSchedule => (schedule.kind === "daily" || schedule.kind === "cron") ? { ...schedule, timeZone: schedule.timeZone ?? hostTimeZone } : schedule;
  const [editing, setEditing] = useState<Routine | "new" | null>(null);

  const setRoutines = (routines: Routine[]) => onPatch({ routines });
  const update = (id: string, patch: Partial<Routine>) => setRoutines(bot.routines.map((routine) => (routine.id === id ? { ...routine, ...patch } : routine)));
  const recordOf = (routine: Routine) => records.data?.routines[routine.id];

  const run = async (routine: Routine) => {
    try {
      await flush();
      const { run: started } = await runNow({ botId: bot.id, routineId: routine.id });
      if (started.status === "running") toast.show(t("Started \"{{name}}\". It appears as a chat under {{bot}}.", { name: routine.name, bot: bot.name }), { variant: "success" });
      else if (started.status === "skipped-busy") toast.show(t("\"{{name}}\" is still working on its last run.", { name: routine.name }));
      else toast.error(started.error ?? t("Couldn't start the run."));
      void queryClient.invalidateQueries({ queryKey: ["paseo-bot-chat"] });
    } catch (error) {
      toast.error(errorText(error));
    }
  };

  const stop = async (routine: Routine, run: RoutineRun) => {
    if (run.status !== "running") return;
    const pending = stopRequests.current.request({ botId: bot.id, routineId: routine.id, runId: run.id }, cancelRun);
    if (!pending) return;
    setStopping((current) => new Set([...current, run.id]));
    setStopErrors((current) => ({ ...current, [run.id]: "" }));
    try {
      const result = await pending;
      // Update both this history and the global overview immediately. Refresh
      // afterward in case the run completed while the interruption was pending.
      queryClient.setQueriesData<Awaited<ReturnType<typeof status>>>({ queryKey: ROUTINES_KEY }, (current) => {
        const record = current?.routines[routine.id];
        if (!current || !record) return current;
        return { ...current, routines: { ...current.routines, [routine.id]: { ...record, runs: record.runs.map((entry) => entry.id === run.id ? result.run : entry) } } };
      });
      const notice = routineStopNotice(result);
      toast.show(notice.message, notice.variant ? { variant: notice.variant } : undefined);
      if (result.run.status === "running") setStopErrors((current) => ({ ...current, [run.id]: notice.message }));
    } catch (error) {
      const message = errorText(error);
      setStopErrors((current) => ({ ...current, [run.id]: message }));
      toast.error(message);
    } finally {
      setStopping((current) => new Set([...current].filter((id) => id !== run.id)));
      void queryClient.invalidateQueries({ queryKey: ROUTINES_KEY });
    }
  };

  const copyWebhook = async (routine: Routine) => {
    try {
      await flush();
      await copyText((await webhook({ routineId: routine.id })).url);
      toast.show(t("Webhook URL copied"), { variant: "success" });
    } catch (error) {
      toast.error(errorText(error));
    }
  };

  const remove = async (routine: Routine) => {
    const confirmed = await confirmDialog({
      title: t("Delete routine"),
      message: t("Delete \"{{name}}\"? This cannot be undone.", { name: routine.name }),
      confirmLabel: t("Delete"),
      destructive: true,
    });
    if (confirmed) setRoutines(bot.routines.filter((entry) => entry.id !== routine.id));
  };

  if (!host.isLocal) {
    return <Alert colors={colors} description={t("Routines run on the host that stores the bot. Switch the bot to this host to schedule it.")} />;
  }

  const now = new Date();
  const upcoming = bot.routines
    .filter((routine) => routine.enabled)
    .flatMap((routine) => upcomingRuns(scheduleFor(routine.schedule), new Date(recordOf(routine)?.lastRunAt ?? routine.createdAt), now, UPCOMING).map((at) => ({ at, routine })))
    .filter(({ at }) => at.getTime() - now.getTime() <= UPCOMING_DAYS * 86_400_000)
    .sort((a, b) => a.at.getTime() - b.at.getTime())
    .slice(0, UPCOMING);
  const recent = visibleRoutineRuns(bot.routines, records.data?.routines ?? {}, RECENT);
  const latestRun = recent.reduce<(typeof recent)[number] | null>((latest, entry) => !latest || Date.parse(entry.run.startedAt) > Date.parse(latest.run.startedAt) ? entry : latest, null);

  return (
    <>
      {records.isError ? <Alert colors={colors} description={errorText(records.error)} actionLabel={t("Retry")} onAction={() => void records.refetch()} /> : null}
      {records.data?.scheduler === false ? (
        <View style={{ marginBottom: 24 }}>
          <Alert colors={colors} variant="warning" description={records.data.error ?? t("The scheduler is connecting to Paseo. Routines resume when the connection is ready.")} />
        </View>
      ) : null}
      <SettingsSection
        title={t("Routines")}
        info={t("Routines can create a new chat for each run or reuse one chat. Runs missed by under 12 hours catch up once.")}
        trailing={<SectionLink colors={colors} label={t("New routine")} onPress={() => setEditing("new")} />}
      >
        <SettingsCard>
          {bot.routines.length === 0 ? <CardNote colors={colors} text={t("No routines yet")} /> : null}
          {bot.routines.map((routine) => {
            const record = recordOf(routine);
            const next = nextRun(scheduleFor(routine.schedule), new Date(record?.lastRunAt ?? routine.createdAt), now);
            const badge = routineState(routine, next);
            return (
              <PressableRow key={routine.id} colors={colors} accessibilityLabel={t("Edit routine {{name}}", { name: routine.name })} onPress={() => setEditing(routine)}>
                {() => (
                  <>
                    <RowText colors={colors} label={routine.name || t("Untitled routine")} hint={routineMeta(routine, record?.runs.at(-1), next)} hintLines={2} />
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                      <StatusBadge colors={colors} label={badge.label} variant={badge.variant} />
                      <KebabButton
                        colors={colors}
                        label={t("Routine actions")}
                        onOpen={(anchor) =>
                          menu.open({
                            anchor,
                            align: "end",
                            width: 220,
                            title: routine.name || t("Routine"),
                            entries: [
                              { label: t("Edit routine"), icon: "Pencil", onSelect: () => setEditing(routine) },
                              routine.enabled
                                ? { label: t("Pause routine"), icon: "Pause", onSelect: () => update(routine.id, { enabled: false }) }
                                : { label: t("Resume routine"), icon: "Play", onSelect: () => update(routine.id, { enabled: true }) },
                              { label: t("Run now"), icon: "RotateCw", disabled: !routine.prompt.trim(), pendingLabel: t("Starting..."), onSelect: () => run(routine) },
                              ...(routine.schedule.kind === "webhook" ? [{ label: t("Copy webhook URL"), icon: "Webhook", onSelect: () => copyWebhook(routine) }] : []),
                              { kind: "separator" as const },
                              { label: t("Delete routine"), icon: "Trash2", destructive: true, onSelect: () => void remove(routine) },
                            ],
                          })
                        }
                      />
                    </View>
                  </>
                )}
              </PressableRow>
            );
          })}
        </SettingsCard>
      </SettingsSection>
      {bot.routines.length ? (
        <SettingsSection title={t("Activity")}>
          <SettingsCard>
            <DrillRow
              colors={colors}
              label={t("Runs")}
              hint={[upcoming[0] ? t("Next {{time}}", { time: runTime(upcoming[0].at, now) }) : null, latestRun ? t("last {{time}}", { time: runTime(new Date(latestRun.run.startedAt), now) }) : null].filter(Boolean).join(", ") || t("None yet")}
              onPress={() => setRuns(true)}
            />
          </SettingsCard>
        </SettingsSection>
      ) : null}
      {runs ? (
        <Modal title={t("Runs")} open onOpenChange={(next) => !next && setRuns(false)}>
          <Modal.Content contentContainerStyle={{ gap: 0 }}>
            <SettingsSection title={t("Upcoming")} info={t("The next runs over the coming {{days}} days, in your device's time zone.", { days: UPCOMING_DAYS })}>
              <SettingsCard>
                {upcoming.length === 0 ? <CardNote colors={colors} text={t("Nothing scheduled")} /> : null}
                {upcoming.map(({ at, routine }) => (
                  <SettingsRow key={`${routine.id}:${at.getTime()}`} label={runTime(at, now)} hint={routine.name} />
                ))}
              </SettingsCard>
            </SettingsSection>
            <SettingsSection title={t("Active and recent runs")} info={t("Open a run to see its chat. Stop ends an active turn without changing its schedule or undoing actions already completed.")}>
              <SettingsCard>
                {recent.length === 0 ? <CardNote colors={colors} text={t("No runs yet")} /> : null}
                {recent.map(({ run: entry, routine }) => {
                  const hint = [`${runTime(new Date(entry.startedAt), now)} · ${t(RUN_LABELS[entry.status])} · ${t(TRIGGER_LABELS[entry.trigger])}`, entry.error ?? entry.output].filter(Boolean).join("\n");
                  const agentId = entry.agentId;
                  return <Fragment key={entry.id}>
                    {agentId ? <SettingsAction
                      label={routine.name}
                      hint={hint}
                      actionLabel={t("Open chat")}
                      onPress={() => {
                        setRuns(false);
                        onOpenChat(agentId);
                      }}
                    /> : <SettingsRow label={routine.name} hint={hint} />}
                    {entry.status === "running" ? <SettingsAction label={t("Active run")} actionLabel={stopping.has(entry.id) ? t("Stopping…") : stopErrors[entry.id] ? t("Retry stop") : t("Stop")} disabled={stopping.has(entry.id)} error={stopErrors[entry.id]} onPress={() => void stop(routine, entry)} /> : null}
                  </Fragment>;
                })}
              </SettingsCard>
            </SettingsSection>
          </Modal.Content>
        </Modal>
      ) : null}
      {editing ? (
        <RoutineForm
          colors={colors}
          bot={bot}
          host={host}
          hostTimeZone={hostTimeZone}
          routine={editing === "new" ? null : editing}
          mutedChatIds={bot.mutedChatIds ?? []}
          onToggleMutedChat={(chatId, muted) => {
            const next = new Set(bot.mutedChatIds ?? []);
            if (muted) next.add(chatId);
            else next.delete(chatId);
            onPatch({ mutedChatIds: [...next] });
          }}
          onCancel={() => setEditing(null)}
          onSubmit={(routine) => {
            setRoutines(editing === "new" ? [...bot.routines, routine] : bot.routines.map((entry) => (entry.id === routine.id ? routine : entry)));
            setEditing(null);
          }}
        />
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------- form

const CUSTOM_CRON = "Custom cron";
const ONCE = "once";
const INTERVAL = "interval";
const WEBHOOK = "webhook";
const OWN_CHAT = "own";

function inAnHour(): Date {
  const at = new Date(Date.now() + 60 * 60_000);
  at.setSeconds(0, 0);
  return at;
}

interface RoutineFormProps {
  colors: Colors;
  bot: Bot;
  host: BotHost;
  routine: Routine | null;
  hostTimeZone: string;
  mutedChatIds: readonly string[];
  onToggleMutedChat(chatId: string, muted: boolean): void;
  onCancel(): void;
  onSubmit(routine: Routine): void;
}

function RoutineForm({ colors, bot, host, hostTimeZone, routine, mutedChatIds, onToggleMutedChat, onCancel, onSubmit }: RoutineFormProps) {
  const original: RoutineSchedule = routine?.schedule ?? { kind: "cron", expression: "0 9 * * 1-5" };
  // A new routine's id is picked now so its webhook URL can be shown before saving.
  const [id] = useState(() => routine?.id ?? newRoutineId());
  const [name, setName] = useState(routine?.name ?? "");
  const [prompt, setPrompt] = useState(routine?.prompt ?? "");
  const [promptTouched, setPromptTouched] = useState(false);
  const [schedule, setSchedule] = useState<RoutineSchedule>(original);
  const [resultsChatId, setResultsChatId] = useState<string | null>(routine?.resultsChatId ?? null);
  const [runChatMode, setRunChatMode] = useState<"new" | "reuse">(routine?.runChatMode ?? "new");
  const [archiveRunChat, setArchiveRunChat] = useState(routine?.archiveRunChat ?? false);
  const [timeZone, setTimeZone] = useState((original.kind === "daily" || original.kind === "cron" ? original.timeZone : undefined) ?? hostTimeZone);
  const [intervalText, setIntervalText] = useState(String(original.kind === "interval" ? original.minutes : 60));
  const [cronText, setCronText] = useState(() => scheduleToCron(original) ?? "0 9 * * *");
  const [onceText, setOnceText] = useState(() => formatLocalDateTime(original.kind === "once" ? new Date(original.at) : inAnHour(), timeZone));
  // Presets rewrite the cron field; remounting it is how Paseo's CadenceEditor resets it too.
  const [cronKey, setCronKey] = useState(0);
  const chats = useBotChats(host, bot.id);

  const once = schedule.kind === "once";
  const hook = schedule.kind === "webhook";
  const interval = schedule.kind === "interval";
  const zoneError = !hook && !interval && !validTimeZone(timeZone) ? t("Use an IANA time zone, for example Europe/Prague") : null;
  const minutes = Number(intervalText);
  const intervalError = interval && (!Number.isInteger(minutes) || minutes < 5 || minutes > 1440) ? t("Enter a whole number from 5 to 1440") : null;
  const trimmedCron = cronText.trim();
  const presetValue = once ? ONCE : hook ? WEBHOOK : interval ? INTERVAL : (CRON_PRESETS.find((preset) => preset.expression === trimmedCron)?.id ?? CUSTOM_CRON);
  const cronError = once || hook || interval ? null : validateCron(trimmedCron);
  const onceDate = once ? parseLocalDateTime(onceText, timeZone) : null;
  const onceChanged = original.kind !== "once" || onceDate?.getTime() !== new Date(original.at).getTime();
  const onceError = !once || zoneError ? null : !onceDate ? t("Use YYYY-MM-DD HH:MM") : onceChanged && onceDate.getTime() <= Date.now() ? t("Pick a time in the future") : null;
  const canSubmit = prompt.trim().length > 0 && prompt.length <= 20_000 && !cronError && !onceError && !zoneError && !intervalError;
  const dirty = name !== (routine?.name ?? "") || prompt !== (routine?.prompt ?? "") || JSON.stringify(schedule) !== JSON.stringify(original) || resultsChatId !== (routine?.resultsChatId ?? null) || runChatMode !== (routine?.runChatMode ?? "new") || archiveRunChat !== (routine?.archiveRunChat ?? false);
  const cancel = async () => {
    if (dirty && !(await confirmDialog({ title: t("Discard changes"), message: t("Discard your changes to {{name}}?", { name: routine ? routine.name : name.trim() || t("New routine") }), confirmLabel: t("Discard"), destructive: true }))) return;
    onCancel();
  };

  // Runs' own chats aren't offered as a results chat; a chosen chat that's gone stays listed so it can be changed.
  const resultChats = (chats.data ?? []).filter((chat) => !chat.labels?.[ROUTINE_LABEL]);
  const resultOptions = [
    { label: t("Only the run's own chat"), value: OWN_CHAT },
    ...resultChats.map((chat) => ({ label: displayTitle(chat.title), value: chat.id })),
    ...(resultsChatId && !resultChats.some((chat) => chat.id === resultsChatId) ? [{ label: t("A chat that's no longer here"), value: resultsChatId }] : []),
  ];

  const submit = () => {
    const firstLine = prompt.trim().split("\n")[0]!.slice(0, 60);
    const base: Routine = routine ?? { id, name: "", prompt: "", enabled: true, schedule, resultsChatId: null, createdAt: new Date().toISOString() };
    if (!canSubmit) return;
    const savedSchedule: RoutineSchedule = once ? { kind: "once", at: onceDate!.toISOString() }
      : interval ? { kind: "interval", minutes }
      : hook ? { kind: "webhook" }
      : { kind: "cron", expression: trimmedCron, timeZone };
    onSubmit({ ...base, name: name.trim().slice(0, 80) || firstLine, prompt: prompt.trim(), schedule: savedSchedule, resultsChatId, runChatMode, archiveRunChat });
  };

  return (
    <Modal title={routine ? t("Edit routine") : t("New routine")} open onOpenChange={(open) => !open && void cancel()}>
      <Modal.Content contentContainerStyle={{ gap: 0 }}>
        <View style={{ marginBottom: 24 }}>
          <SettingsCard>
            <InputField colors={colors} label={t("Name")} initialValue={name} placeholder={t("Morning check-in")} onChangeText={setName} />
            <TextAreaField colors={colors} label={t("Prompt")} hint={t("Sent as the first message of each run")} error={prompt.length > 20_000 ? t("Keep the prompt within 20,000 characters") : promptTouched && prompt.trim().length === 0 ? t("Enter a prompt.") : null} defaultValue={prompt} onChangeText={setPrompt} onBlur={() => setPromptTouched(true)} placeholder={t("What should the bot do each run?")} />
          </SettingsCard>
        </View>
        <SettingsSection title={t("Cadence")} info={t("A run that is still working when the next is due is skipped. Calendar schedules follow the selected time zone, including daylight saving.")}>
          <SettingsCard>
            <SettingsSelect
              label={t("Repeats")}
              value={presetValue}
              options={[...CRON_PRESETS.map((preset) => ({ label: t(preset.label), value: preset.id })), { label: t("Custom cron"), value: CUSTOM_CRON }, { label: t("Fixed interval"), value: INTERVAL }, { label: t("Once"), value: ONCE }, { label: t("When its webhook is called"), value: WEBHOOK }]}
              onValueChange={(value) => {
                if (value === INTERVAL) { setSchedule({ kind: "interval", minutes: Number(intervalText) || 60 }); return; }
                if (value === CUSTOM_CRON) { setSchedule({ kind: "cron", expression: cronText, timeZone }); return; }
                if (value === ONCE) {
                  setSchedule({ kind: "once", at: (parseLocalDateTime(onceText, timeZone) ?? inAnHour()).toISOString() });
                  return;
                }
                if (value === WEBHOOK) {
                  setSchedule({ kind: "webhook" });
                  return;
                }
                const preset = CRON_PRESETS.find((entry) => entry.id === value);
                if (!preset) return;
                setCronText(preset.expression);
                setCronKey((key) => key + 1);
                setSchedule({ kind: "cron", expression: preset.expression, timeZone });
              }}
            />
            {!hook && !interval ? <InputField colors={colors} label={t("Time zone")} initialValue={timeZone} placeholder="Europe/Prague" hint={t("Host: {{zone}}", { zone: hostTimeZone })} error={zoneError} autoCapitalize="none" autoCorrect={false} onChangeText={setTimeZone} /> : null}
            {hook ? (
              routine ? <WebhookRows colors={colors} routineId={id} /> : <CardNote colors={colors} text={t("Save this routine to get its webhook URL. Only callers on the host can reach this URL.")} />
            ) : interval ? (
              <InputField colors={colors} label={t("Every (minutes)")} initialValue={intervalText} hint={t("5 to 1440 minutes. Fixed intervals keep their cadence.")} error={intervalError} onChangeText={setIntervalText} />
            ) : once ? (
              <InputField colors={colors}
                key="once"
                label={t("At")}
                hint={onceDate ? t("{{time}} on your device", { time: onceDate.toLocaleString() }) : t("YYYY-MM-DD HH:MM in the selected time zone")}
                error={onceError}
                initialValue={onceText}
                placeholder="2026-09-27 09:00"
                onChangeText={(text) => {
                  setOnceText(text);
                  const at = parseLocalDateTime(text, timeZone);
                  if (at) setSchedule({ kind: "once", at: at.toISOString() });
                }}
              />
            ) : (
              <InputField colors={colors}
                key={`cron-${cronKey}`}
                label={t("Cron")}
                monospace
                autoCapitalize="none"
                autoCorrect={false}
                hint={trimmedCron ? (describeCron(trimmedCron) ?? trimmedCron) : undefined}
                error={cronError}
                initialValue={cronText}
                placeholder="0 9 * * *"
                onChangeText={(text) => {
                  setCronText(text);
                  setSchedule({ kind: "cron", expression: text.trim(), timeZone });
                }}
              />
            )}
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title={t("Run chat")} info={t("Choose whether each run gets a new chat or all runs reuse one chat.")}>
          <SettingsCard>
            <SettingsSelect
              label={t("Run chat")}
              value={runChatMode}
              options={[{ label: t("New chat for each run"), value: "new" }, { label: t("Reuse one chat"), value: "reuse" }]}
              onValueChange={(value) => setRunChatMode(value === "reuse" ? "reuse" : "new")}
            />
            {runChatMode === "new" ? (
              <SettingsSwitch
                label={t("Archive run chats after they finish")}
                hint={t("Hides successful run chats from the chat list. Failed runs stay visible.")}
                value={archiveRunChat}
                onValueChange={setArchiveRunChat}
              />
            ) : (
              <CardNote colors={colors} text={t("The first run creates one chat; later runs reuse it.")} />
            )}
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title={t("Results")} info={t("A results chat gets a card for each run with how it went.")}>
          <SettingsCard>
            <SettingsSelect label={t("Post results to")} value={resultsChatId ?? OWN_CHAT} options={resultOptions} onValueChange={(value) => setResultsChatId(value === OWN_CHAT ? null : value)} />
            {resultsChatId ? (
              <SettingsSwitch
                label={t("Mute run cards in this topic")}
                hint={t("Scheduled runs still happen, but this topic won't get a card for each run.")}
                value={mutedChatIds.includes(resultsChatId)}
                onValueChange={(muted) => onToggleMutedChat(resultsChatId, muted)}
              />
            ) : null}
          </SettingsCard>
        </SettingsSection>
        <SheetFooter>
          <Button colors={colors} size="md" label={t("Cancel")} onPress={() => void cancel()} style={{ flex: 1 }} />
          <Button colors={colors} size="md" variant="default" label={routine ? t("Save changes") : t("Create routine")} disabled={!canSubmit} onPress={submit} style={{ flex: 1 }} />
        </SheetFooter>
      </Modal.Content>
    </Modal>
  );
}

/** The routine's webhook URL with Copy, and New URL to stop the old one working. */
function WebhookRows({ colors, routineId }: { colors: Colors; routineId: string }) {
  const webhook = useRpc(routineWebhookRpc);
  const toast = useToast();
  const queryClient = useQueryClient();
  const key = ["paseo-bot-chat", "webhook", routineId];
  const url = useQuery({ queryKey: key, queryFn: () => webhook({ routineId }) });

  const rotate = async () => {
    const confirmed = await confirmDialog({ title: t("New webhook URL"), message: t("The current URL stops working. Anything that calls it needs the new one."), confirmLabel: t("Replace"), destructive: true });
    if (!confirmed) return;
    try {
      queryClient.setQueryData(key, await webhook({ routineId, rotate: true }));
    } catch (error) {
      toast.error(errorText(error));
    }
  };

  const value = url.data?.url;
  return (
    <>
      <SettingsAction
        label={t("Webhook URL")}
        hint={value ?? (url.isError ? errorText(url.error) : t("Loading..."))}
        actionLabel={t("Copy")}
        disabled={!value}
        onPress={() => void copyText(value!).then(() => toast.show(t("Webhook URL copied"), { variant: "success" })).catch((error) => toast.error(errorText(error)))}
      />
      <SettingsAction label={t("New URL")} hint={t("POST to it from this computer; the body reaches the bot as data, not instructions.")} actionLabel={t("Replace")} disabled={!value} onPress={() => void rotate()} />
    </>
  );
}
