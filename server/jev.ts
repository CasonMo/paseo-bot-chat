import { join } from "node:path";
import { z } from "zod";
import {
  buildJevRouteRequest,
  buildJevTodoRequest,
  DEFAULT_JEV_BASE_URL,
  DEFAULT_JEV_MODEL,
  inspectJevTodoAnswer,
  inspectJevRouteAnswer,
  isRoomFollowUp,
  JEV_BASE_URL_MAX,
  JEV_KEY_MAX,
  JEV_MODEL_MAX,
  jevSystemOneEndpoint,
  normalizeJevBaseUrl,
  normalizeJevModel,
  normalizeRoomRoutingMode,
  type JevDebugDecision,
  type JevDebugWatchEvent,
  type JevHistoryMessage,
  type JevRouteFailureReason,
  type JevRouteResult,
  type JevStatus,
  type RoomRoutingMode,
  type RoomRouteCandidate,
} from "../shared/room-routing";
import { mentionedBotIds, mentionsEveryone, roomLead } from "../shared/group-chat";
import { isInternalJevMessageText } from "../shared/route-history";
import type { BotSettingsValues, GroupChat } from "../shared/bot";
import { pluginDataPath } from "./bot-home";
import { pickRoomBot } from "./channel-topics";
import type { BotsHost } from "./host";
import { postBoundedJson } from "./bounded-json";
import { jsonStore } from "./json-store";
import {
  clearJevDebug,
  confirmJevDebugRecord,
  currentJevDebugEpoch,
  getJevDebugRecord,
  listJevDebugDecisions,
  newJevDebugTraceId,
  recordJevDebugDecision,
  subscribeJevDebugChange,
  type JevDebugExternalOrigin,
} from "./jev-debug";

const JEV_KEY_PATTERN = /^[\x21-\x7e]+$/;
let settingsGeneration = 0;
const settingsListeners = new Set<() => void>();

interface JevSettings {
  apiKey: string | null;
  baseUrl: string;
  model: string;
  mode: RoomRoutingMode;
  debug: boolean;
}

export interface JevSaveInput {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
}

class JevInputError extends Error {}

const storedSettingsSchema = z.object({
  apiKey: z.string().min(1).max(JEV_KEY_MAX).nullable().optional(),
  baseUrl: z.string().max(JEV_BASE_URL_MAX).optional(),
  model: z.string().max(JEV_MODEL_MAX).optional(),
  mode: z.unknown().optional(),
  debug: z.unknown().optional(),
});

function parseStoredSettings(value: unknown): JevSettings {
  const parsed = storedSettingsSchema.safeParse(value);
  if (!parsed.success) throw new Error("Invalid Jev settings");
  const apiKey = parsed.data.apiKey ?? null;
  if (apiKey !== null && !JEV_KEY_PATTERN.test(apiKey)) throw new Error("Invalid Jev settings");
  const baseUrl = parsed.data.baseUrl === undefined ? DEFAULT_JEV_BASE_URL : normalizeJevBaseUrl(parsed.data.baseUrl);
  const model = parsed.data.model === undefined ? DEFAULT_JEV_MODEL : normalizeJevModel(parsed.data.model);
  if (!baseUrl || !model) throw new Error("Invalid Jev settings");
  return { apiKey, baseUrl, model, mode: normalizeRoomRoutingMode(parsed.data.mode), debug: parsed.data.debug === true };
}

const jevSettings = jsonStore<JevSettings>(
  () => join(pluginDataPath(), "jev.json"),
  16 * 1024,
  parseStoredSettings,
  () => ({ apiKey: null, baseUrl: DEFAULT_JEV_BASE_URL, model: DEFAULT_JEV_MODEL, mode: "admin", debug: false }),
  "the Jev settings",
);

function fail(reason: JevRouteFailureReason): JevRouteResult {
  return { ok: false, reason };
}

function activeMode(settings: JevSettings): RoomRoutingMode {
  return settings.mode === "jev" && settings.apiKey ? "jev" : "admin";
}

function statusOf(settings: JevSettings): JevStatus {
  return { configured: !!settings.apiKey, baseUrl: settings.baseUrl, model: settings.model, mode: activeMode(settings), debug: settings.debug };
}

function invalid(message: string): never {
  throw new JevInputError(message);
}

export async function jevStatus(): Promise<JevStatus> {
  try {
    return statusOf(await jevSettings.read());
  } catch {
    throw new Error("Couldn't read the Jev settings.");
  }
}

/** Effective host-wide routing mode; unreadable or damaged settings stay on AdminBot. */
export async function jevRoutingMode(): Promise<RoomRoutingMode> {
  try {
    return activeMode(await jevSettings.read());
  } catch {
    return "admin";
  }
}

/** Internal read for host features that use the configured gateway without changing Jev. */
export async function jevGatewayForRecommendations(): Promise<{ ok: true; baseUrl: string; apiKey: string | null } | { ok: false }> {
  try {
    const settings = await jevSettings.read();
    return { ok: true, baseUrl: settings.baseUrl, apiKey: settings.apiKey };
  } catch {
    return { ok: false };
  }
}

/** Notifies host features when saved Jev key/gateway/model or mode changes (never debug). */
export function subscribeJevSettingsChange(listener: () => void): () => void {
  settingsListeners.add(listener);
  return () => { settingsListeners.delete(listener); };
}

/** Debug display is opt-in and never enabled by a saved key or a readable config alone. */
export async function jevDebugEnabled(): Promise<boolean> {
  try {
    return (await jevSettings.read()).debug === true;
  } catch {
    return false;
  }
}

/** Pushes safe debug decisions for one topic; turning debug off clears them immediately. */
export function watchJevDebug(
  roomId: string,
  threadId: string,
  signal: AbortSignal,
  push: (event: JevDebugWatchEvent) => Promise<unknown>,
): void {
  if (signal.aborted) return;
  let last = "";
  let running = false;
  let dirty = false;
  const emit = async () => {
    if (signal.aborted) return;
    if (running) {
      dirty = true;
      return;
    }
    running = true;
    try {
      do {
        dirty = false;
        const enabled = await jevDebugEnabled();
        const event: JevDebugWatchEvent = { enabled, decisions: enabled ? listJevDebugDecisions(roomId, threadId) : [] };
        const key = JSON.stringify(event);
        if (key !== last && !signal.aborted) {
          await push(event);
          last = key;
        }
      } while (dirty && !signal.aborted);
    } catch {
      // Display failures never affect delivery; the next change or subscription retries.
    } finally {
      running = false;
    }
  };
  const stop = subscribeJevDebugChange(() => { void emit(); });
  signal.addEventListener("abort", stop, { once: true });
  void emit();
}

/** Saves host-only Jev settings; key-only compatibility keeps an official endpoint and rejects a moved one. */
export async function saveJevKey(input: string | JevSaveInput): Promise<JevStatus> {
  const raw = typeof input === "string" ? { apiKey: input } : input;
  if (raw.apiKey !== undefined && typeof raw.apiKey !== "string") invalid("Enter a valid Jev API key.");
  const rawKey = raw.apiKey?.trim() ?? "";
  let apiKey: string | null = null;
  if (rawKey) {
    if (rawKey.length > JEV_KEY_MAX || !JEV_KEY_PATTERN.test(rawKey)) invalid("Enter a valid Jev API key.");
    apiKey = rawKey;
  }
  const legacy = raw.baseUrl === undefined && raw.model === undefined;
  const baseUrl = raw.baseUrl === undefined ? null : normalizeJevBaseUrl(raw.baseUrl);
  const model = raw.model === undefined ? null : normalizeJevModel(raw.model);
  if (!legacy) {
    if (raw.baseUrl === undefined || !baseUrl) invalid("Enter a valid Jev API base URL.");
    if (raw.model === undefined || !model) invalid("Enter a valid Jev model.");
  }
  return updateSettings((current) => {
    const mode: RoomRoutingMode = activeMode(current);
    if (legacy) {
      if (!apiKey) invalid("Enter a valid Jev API key.");
      if (current.baseUrl !== DEFAULT_JEV_BASE_URL) invalid("Reopen Jev settings and enter the base URL and model again.");
      const next: JevSettings = { apiKey, baseUrl: current.baseUrl, model: current.model, mode, debug: current.debug };
      return { next, result: statusOf(next) };
    }
    let key: string | null;
    if (apiKey) {
      key = apiKey;
    } else {
      if (!current.apiKey) invalid("Enter a valid Jev API key.");
      if (current.baseUrl !== baseUrl) invalid("Enter the Jev API key again when changing the base URL.");
      key = current.apiKey;
    }
    const next: JevSettings = { apiKey: key, baseUrl: baseUrl!, model: model!, mode, debug: current.debug };
    return { next, result: statusOf(next) };
  });
}

export async function removeJevKey(): Promise<JevStatus> {
  return updateSettings((current) => {
    const next: JevSettings = { apiKey: null, baseUrl: current.baseUrl, model: current.model, mode: "admin", debug: current.debug };
    return { next, result: statusOf(next) };
  });
}

export async function setJevMode(mode: string): Promise<JevStatus> {
  if (mode !== "admin" && mode !== "jev") invalid("Choose a valid routing mode.");
  return updateSettings((current) => {
    if (mode === "jev" && !current.apiKey) invalid("Save a Jev API key before enabling Jev routing.");
    const next: JevSettings = { ...current, mode: mode === "jev" && current.apiKey ? "jev" : "admin" };
    return { next, result: statusOf(next) };
  });
}

/** Turns debug display on or off without touching key, endpoint, model, mode or in-flight route checks. */
export async function setJevDebug(enabled: boolean): Promise<JevStatus> {
  if (typeof enabled !== "boolean") invalid("Choose a valid debug setting.");
  let previous: boolean | null = null;
  const result = await updateSettings((current) => {
    previous = current.debug;
    const next: JevSettings = { ...current, debug: enabled };
    return { next, result: statusOf(next) };
  }, false);
  if (!enabled || previous !== true) clearJevDebug();
  return result;
}

async function updateSettings<T>(change: (current: JevSettings) => { next: JevSettings; result: T }, bumpGeneration = true): Promise<T> {
  try {
    const result = await jevSettings.update(change);
    if (bumpGeneration) {
      settingsGeneration += 1;
      for (const listener of [...settingsListeners]) {
        try {
          listener();
        } catch {
          // A local invalidation listener must never affect a saved routing change.
        }
      }
    }
    return result;
  } catch (error) {
    if (error instanceof JevInputError) throw error;
    throw new Error("Couldn't update the Jev settings.");
  }
}

function isLocalBot(bot: { hostId: string | null; archived: boolean }, localServerId: string | null): boolean {
  return !bot.archived && (!bot.hostId || bot.hostId === localServerId);
}

/** The replying bot and its original agent must still be a valid local member of this topic. */
export function isTodoAuthorAvailable(
  values: BotSettingsValues,
  room: GroupChat,
  thread: GroupChat["threads"][number],
  botId: string,
  agentId: string,
  localServerId: string | null,
): boolean {
  const bot = values.bots.find((entry) => entry.id === botId);
  if (!bot || !isLocalBot(bot, localServerId)) return false;
  if (!room.members.some((member) => member.botId === botId)) return false;
  const member = thread.members.find((entry) => entry.botId === botId);
  if (thread.members.length > 0 && !member) return false;
  if (member?.agentId && member.agentId !== agentId) return false;
  return true;
}

function ownerIdsOf(values: BotSettingsValues, room: GroupChat): string[] {
  const adminId = values.bots.find((bot) => bot.isAdmin && !bot.archived)?.id ?? null;
  const teamLeadId = room.groupId ? (values.groups ?? []).find((group) => group.id === room.groupId)?.leadId ?? null : null;
  return [...new Set([pickRoomBot(values, room)?.id, roomLead(room, adminId, teamLeadId)].filter((id): id is string => !!id))];
}

function roomCandidates(values: BotSettingsValues, room: GroupChat, thread: GroupChat["threads"][number], localServerId: string | null): RoomRouteCandidate[] {
  const members = thread.members.length
    ? thread.members.flatMap((member) => {
        const roomMember = room.members.find((entry) => entry.botId === member.botId);
        return roomMember ? [roomMember] : [];
      })
    : room.members;
  return members.flatMap((member) => {
    const bot = values.bots.find((entry) => entry.id === member.botId && isLocalBot(entry, localServerId));
    return bot ? [{ botId: bot.id, role: bot.title, duty: bot.description }] : [];
  });
}

function namesOf(values: BotSettingsValues, room: GroupChat, threadMemberIds: Set<string> | null): { botId: string; name: string }[] {
  const ids = new Set(room.members.map((member) => member.botId));
  for (const id of threadMemberIds ?? []) ids.add(id);
  return [...ids].flatMap((id) => {
    const bot = values.bots.find((entry) => entry.id === id);
    return bot ? [{ botId: bot.id, name: bot.name }] : [];
  });
}

async function postJev(endpoint: string, apiKey: string, body: unknown, fetchImpl: typeof fetch): Promise<{ ok: true; json: unknown } | { ok: false; reason: "timeout" | "http" | "invalid" }> {
  return postBoundedJson(endpoint, apiKey, body, fetchImpl);
}

export interface JevRouteInput {
  roomId: string;
  threadId: string;
  text: string;
  hasQuote?: boolean;
  history?: readonly JevHistoryMessage[];
}

export interface JevRouteOptions {
  loadHistory?: (context: {
    values: BotSettingsValues;
    room: GroupChat;
    thread: GroupChat["threads"][number];
    candidates: readonly RoomRouteCandidate[];
    localServerId: string | null;
  }) => Promise<readonly JevHistoryMessage[]>;
}

export interface JevDebugConfirmInput {
  traceId: string;
  roomId: string;
  threadId: string;
  clientMessageId: string;
  recipientBotId: string;
  external?: JevDebugExternalOrigin;
}

/** Confirms the real recipient of a completed Jev decision; the client only supplies ids, never display fields. */
export async function confirmJevDebug(
  host: BotsHost,
  input: JevDebugConfirmInput,
): Promise<{ ok: boolean; created: boolean; view: JevDebugDecision | null }> {
  const reject: { ok: boolean; created: boolean; view: JevDebugDecision | null } = { ok: false, created: false, view: null };
  try {
    if (!(await jevDebugEnabled())) return reject;
    const record = getJevDebugRecord(input.traceId);
    if (!record || record.roomId !== input.roomId || record.threadId !== input.threadId) return reject;
    if (record.external && !input.external) return reject;
    const values = await host.values();
    if (!values) return reject;
    const room = (values.groupChats ?? []).find((entry) => entry.id === input.roomId);
    const thread = room?.threads.find((entry) => entry.id === input.threadId);
    if (!room || !thread) return reject;
    const localServerId = await host.localServerId();
    const activeCandidate = roomCandidates(values, room, thread, localServerId).some((entry) => entry.botId === input.recipientBotId);
    const activeRoomMember = room.members.some((member) => member.botId === input.recipientBotId) &&
      values.bots.some((bot) => bot.id === input.recipientBotId && !bot.archived);
    const picked = record.outcome === "ok" && record.selectedBotId === input.recipientBotId;
    const originalOwner = record.ownerIds.includes(input.recipientBotId);
    if (!((picked && activeCandidate) || (originalOwner && activeRoomMember))) return reject;
    const bot = values.bots.find((entry) => entry.id === input.recipientBotId);
    if (!bot) return reject;
    const confirmed = confirmJevDebugRecord(record, {
      clientMessageId: input.clientMessageId,
      recipientBotId: input.recipientBotId,
      recipientName: bot.name,
      ...(input.external ? { external: input.external } : {}),
    });
    return confirmed ? { ok: true, created: confirmed.created, view: confirmed.decision } : reject;
  } catch {
    return reject;
  }
}

async function settingsStillMatch(snapshot: JevSettings, generation: number): Promise<JevRouteFailureReason | null> {
  let latest: JevSettings;
  try {
    latest = await jevSettings.read();
  } catch {
    return "unavailable";
  }
  if (latest.mode !== "jev") return "not-enabled";
  if (!latest.apiKey) return "not-configured";
  if (latest.apiKey !== snapshot.apiKey || latest.baseUrl !== snapshot.baseUrl || latest.model !== snapshot.model) return "unavailable";
  if (settingsGeneration !== generation) return "unavailable";
  return null;
}

/** Validates the real room, thread, mode and candidates, then asks Jev; any failure falls back to the caller's owner. */
export async function routeWithJev(
  host: BotsHost,
  input: JevRouteInput,
  fetchImpl: typeof fetch = fetch,
  options?: JevRouteOptions,
): Promise<JevRouteResult> {
  const generation = settingsGeneration;
  const debugEpoch = currentJevDebugEpoch();
  let settings: JevSettings;
  try {
    settings = await jevSettings.read();
  } catch {
    return fail("unavailable");
  }
  if (settings.mode !== "jev") return fail("not-enabled");
  if (!settings.apiKey) return fail("not-configured");
  let values: BotSettingsValues | null;
  try {
    values = await host.values();
  } catch {
    return fail("unavailable");
  }
  if (!values) return fail("unavailable");
  const room = (values.groupChats ?? []).find((entry) => entry.id === input.roomId);
  if (!room) return fail("room-missing");
  const thread = room.threads.find((entry) => entry.id === input.threadId);
  if (!thread) return fail("thread-missing");
  if (thread.taskId) return fail("task-topic");
  const threadMemberIds = thread.members.length ? new Set(thread.members.map((member) => member.botId)) : null;
  if (mentionsEveryone(input.text) || mentionedBotIds(input.text, namesOf(values, room, threadMemberIds), { includeEveryone: false }).length > 0) return fail("named");
  if (isRoomFollowUp(input.text, !!input.hasQuote)) return fail("follow-up");
  if (!input.text.trim()) return fail("no-text");
  if (isInternalJevMessageText(input.text)) return fail("no-text");
  const localServerId = await host.localServerId();
  const candidates = roomCandidates(values, room, thread, localServerId);
  if (!candidates.length) return fail("no-candidates");
  if (candidates.length === 1 && candidates[0]!.botId === pickRoomBot(values, room)?.id) return fail("single-candidate");
  let history: readonly JevHistoryMessage[] = Array.isArray(input.history) ? input.history : [];
  if (!history.length && options?.loadHistory) {
    try {
      history = await options.loadHistory({ values, room, thread, candidates, localServerId });
    } catch {
      history = [];
    }
  }
  const built = buildJevRouteRequest({ text: input.text, candidates, model: settings.model, history });
  if (!built) return fail("no-candidates");
  const endpoint = jevSystemOneEndpoint(settings.baseUrl);
  if (!endpoint) return fail("unavailable");
  const beforeSend = await settingsStillMatch(settings, generation);
  if (beforeSend) return fail(beforeSend);
  const traceId = settings.debug ? newJevDebugTraceId() : undefined;
  const startedAt = Date.now();
  const debugCandidates = traceId
    ? candidates.map((candidate, index) => ({
        option: `option_${index + 1}`,
        botId: candidate.botId,
        name: values.bots.find((bot) => bot.id === candidate.botId)?.name ?? "",
        dutyConfigured: Boolean((candidate.role ?? "").trim() || (candidate.duty ?? "").trim()),
      }))
    : [];
  const ownerIds = traceId ? ownerIdsOf(values, room) : [];
  const finish = (result: JevRouteResult, detail?: { selected: string | null; confidence: number | null }): JevRouteResult => {
    if (!traceId || currentJevDebugEpoch() !== debugEpoch) return result;
    const selected = detail?.selected ?? null;
    let recorded = false;
    try {
      recorded = recordJevDebugDecision({
        epoch: debugEpoch,
        traceId,
        roomId: input.roomId,
        threadId: input.threadId,
        model: settings.model,
        elapsedMs: Date.now() - startedAt,
        candidates: debugCandidates,
        selected,
        selectedBotId: result.ok ? result.botId : selected ? built.optionBotIds[selected] ?? null : null,
        confidence: detail?.confidence ?? null,
        outcome: result.ok ? "ok" : result.reason,
        ownerIds,
      });
    } catch {
      recorded = false;
    }
    return recorded ? { ...result, traceId } : result;
  };
  const response = await postJev(endpoint, settings.apiKey, built.body, fetchImpl);
  if (!response.ok) return finish(fail(response.reason));
  const inspection = inspectJevRouteAnswer(response.json, built.optionBotIds);
  const detail = { selected: inspection.selected, confidence: inspection.confidence };
  if (!inspection.result.ok) return finish(inspection.result, detail);
  const parsed = inspection.result;
  let latest: BotSettingsValues | null;
  try {
    latest = await host.values();
  } catch {
    return finish(fail("unavailable"), detail);
  }
  if (!latest) return finish(fail("unavailable"), detail);
  const latestRoom = (latest.groupChats ?? []).find((entry) => entry.id === input.roomId);
  const latestThread = latestRoom?.threads.find((entry) => entry.id === input.threadId);
  if (!latestRoom) return finish(fail("room-missing"), detail);
  if (!latestThread) return finish(fail("thread-missing"), detail);
  if (latestThread.taskId) return finish(fail("task-topic"), detail);
  const latestServerId = await host.localServerId();
  const latestCandidates = roomCandidates(latest, latestRoom, latestThread, latestServerId);
  if (!latestCandidates.some((candidate) => candidate.botId === parsed.botId)) return finish(fail("target-unavailable"), detail);
  const afterReply = await settingsStillMatch(settings, generation);
  if (afterReply) return finish(fail(afterReply), detail);
  return finish(parsed, detail);
}

export interface JevTodoInput {
  roomId: string;
  threadId: string;
  botId: string;
  agentId: string;
  reply: string;
  prompt: string;
  history?: readonly JevHistoryMessage[];
}

export interface JevTodoOptions {
  loadHistory?: (context: {
    values: BotSettingsValues;
    room: GroupChat;
    thread: GroupChat["threads"][number];
    candidates: readonly RoomRouteCandidate[];
    localServerId: string | null;
  }) => Promise<readonly JevHistoryMessage[]>;
}

export type JevTodoResult =
  | { ok: true; kind: "assign"; botId: string; confidence: number }
  | { ok: true; kind: "fallback" }
  | { ok: false; reason: JevRouteFailureReason | "done" | "waiting_user" | "unclear" };

function todoFail(reason: Extract<JevTodoResult, { ok: false }>["reason"]): JevTodoResult {
  return { ok: false, reason };
}

/** Judges a completed normal group reply for a concrete pending follow-up; failures never dispatch. */
export async function evaluateJevTodo(
  host: BotsHost,
  input: JevTodoInput,
  fetchImpl: typeof fetch = fetch,
  options?: JevTodoOptions,
): Promise<JevTodoResult> {
  const generation = settingsGeneration;
  let settings: JevSettings;
  try {
    settings = await jevSettings.read();
  } catch {
    return todoFail("unavailable");
  }
  if (settings.mode !== "jev") return todoFail("not-enabled");
  if (!settings.apiKey) return todoFail("not-configured");
  if (isInternalJevMessageText(input.prompt) || isInternalJevMessageText(input.reply)) return todoFail("no-text");
  let values: BotSettingsValues | null;
  try {
    values = await host.values();
  } catch {
    return todoFail("unavailable");
  }
  if (!values) return todoFail("unavailable");
  const room = (values.groupChats ?? []).find((entry) => entry.id === input.roomId);
  if (!room) return todoFail("room-missing");
  const thread = room.threads.find((entry) => entry.id === input.threadId);
  if (!thread) return todoFail("thread-missing");
  if (thread.taskId) return todoFail("task-topic");
  const localServerId = await host.localServerId();
  if (!isTodoAuthorAvailable(values, room, thread, input.botId, input.agentId, localServerId)) return todoFail("target-unavailable");
  const candidates = roomCandidates(values, room, thread, localServerId).filter((candidate) => candidate.botId !== input.botId);
  if (!candidates.length) return todoFail("no-candidates");
  let history: readonly JevHistoryMessage[] = Array.isArray(input.history) ? input.history : [];
  if (!history.length && options?.loadHistory) {
    try {
      history = await options.loadHistory({ values, room, thread, candidates, localServerId });
    } catch {
      history = [];
    }
  }
  const built = buildJevTodoRequest({ reply: input.reply, prompt: input.prompt, candidates, model: settings.model, history });
  if (!built) return todoFail("no-text");
  const endpoint = jevSystemOneEndpoint(settings.baseUrl);
  if (!endpoint) return todoFail("unavailable");
  let beforeValues: BotSettingsValues | null;
  try {
    beforeValues = await host.values();
  } catch {
    return todoFail("unavailable");
  }
  if (!beforeValues) return todoFail("unavailable");
  const beforeRoom = (beforeValues.groupChats ?? []).find((entry) => entry.id === input.roomId);
  const beforeThread = beforeRoom?.threads.find((entry) => entry.id === input.threadId);
  if (!beforeRoom) return todoFail("room-missing");
  if (!beforeThread) return todoFail("thread-missing");
  if (beforeThread.taskId) return todoFail("task-topic");
  const beforeServerId = await host.localServerId();
  if (!isTodoAuthorAvailable(beforeValues, beforeRoom, beforeThread, input.botId, input.agentId, beforeServerId)) {
    return todoFail("target-unavailable");
  }
  const beforeSend = await settingsStillMatch(settings, generation);
  if (beforeSend) return todoFail(beforeSend);
  const response = await postJev(endpoint, settings.apiKey, built.body, fetchImpl);
  if (!response.ok) return todoFail(response.reason);
  const decision = inspectJevTodoAnswer(response.json, built.optionBotIds);
  if (decision.kind === "done" || decision.kind === "waiting_user" || decision.kind === "unclear" || decision.kind === "invalid") {
    return { ok: false, reason: decision.kind };
  }
  let latest: BotSettingsValues | null;
  try {
    latest = await host.values();
  } catch {
    return todoFail("unavailable");
  }
  if (!latest) return todoFail("unavailable");
  const latestRoom = (latest.groupChats ?? []).find((entry) => entry.id === input.roomId);
  const latestThread = latestRoom?.threads.find((entry) => entry.id === input.threadId);
  if (!latestRoom) return todoFail("room-missing");
  if (!latestThread) return todoFail("thread-missing");
  if (latestThread.taskId) return todoFail("task-topic");
  const latestServerId = await host.localServerId();
  if (!isTodoAuthorAvailable(latest, latestRoom, latestThread, input.botId, input.agentId, latestServerId)) {
    return todoFail("target-unavailable");
  }
  if (decision.kind === "assign") {
    const latestCandidates = roomCandidates(latest, latestRoom, latestThread, latestServerId)
      .filter((candidate) => candidate.botId !== input.botId);
    if (!latestCandidates.some((candidate) => candidate.botId === decision.botId)) return todoFail("target-unavailable");
  }
  const afterReply = await settingsStillMatch(settings, generation);
  if (afterReply) return todoFail(afterReply);
  return decision.kind === "assign"
    ? { ok: true, kind: "assign", botId: decision.botId, confidence: decision.confidence }
    : { ok: true, kind: "fallback" };
}
