import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { defaultModelId } from "../shared/bot";
import { botToolName } from "../shared/bot-tools";
import { providerSnapshotEntries } from "../shared/provider-snapshot";
import {
  JEV_BASE_URL_MAX,
  JEV_KEY_MAX,
  JEV_MODEL_MAX,
  normalizeJevBaseUrl,
  normalizeJevModel,
} from "../shared/room-routing";
import {
  buildRecommendationRequest,
  inspectRecommendationAnswer,
  isOfficialRecommendationBaseUrl,
  normalizeRecommendationBaseUrl,
  recommendationChatCompletionsEndpoint,
  RECOMMENDATION_MAX_RECORDS,
  RECOMMENDATION_TTL_MS,
  type RecommendationSource,
  type RecommendationStatus,
  type RecommendationUnavailableReason,
  type RecommendationWatchEvent,
  type RecommendationWatchScope,
} from "../shared/recommendations";
import { isInternalJevMessageText, isInternalRouteMessageIdExcluded, isRouteHistoryMessageIdExcluded, sanitizeJevReplyText } from "../shared/route-history";
import { pluginDataPath } from "./bot-home";
import { postBoundedJson } from "./bounded-json";
import type { BotsHost } from "./host";
import { jevGatewayForRecommendations, subscribeJevSettingsChange } from "./jev";
import { jsonStore } from "./json-store";
import { factsFromEntries } from "./relay-chain";
import type { TurnEntry } from "./turn-reader";

const RECOMMENDATION_KEY_PATTERN = /^[\x21-\x7e]+$/;
const MAX_ATTEMPTED_TURNS = 500;
const MAX_AGENT_STATES = 1000;
const MAX_CONVERSATION_STATES = 500;
const MAX_ENDED_TURNS = 1000;
const CARD_TOOLS: ReadonlySet<string> = new Set([
  "show_card", "propose_skill", "propose_routine", "propose_changes", "propose_soul", "connect_app",
]);

interface StoredRecommendations {
  enabled: boolean;
  source: RecommendationSource;
  confirmedBaseUrl: string | null;
  customBaseUrl: string | null;
  customModel: string | null;
  customApiKey: string | null;
}

class RecommendationInputError extends Error {}

const storedSchema = z.object({
  enabled: z.unknown().optional(),
  source: z.unknown().optional(),
  confirmedBaseUrl: z.string().max(JEV_BASE_URL_MAX).nullable().optional(),
  customBaseUrl: z.string().max(JEV_BASE_URL_MAX).nullable().optional(),
  customModel: z.string().max(JEV_MODEL_MAX).nullable().optional(),
  customApiKey: z.string().max(JEV_KEY_MAX).nullable().optional(),
});

function emptySettings(): StoredRecommendations {
  return {
    enabled: true,
    source: "admin",
    confirmedBaseUrl: null,
    customBaseUrl: null,
    customModel: null,
    customApiKey: null,
  };
}

function parseStoredRecommendations(value: unknown): StoredRecommendations {
  const parsed = storedSchema.safeParse(value);
  if (!parsed.success) throw new Error("Invalid recommended reply settings");
  const raw = parsed.data;
  const customBaseUrl = raw.customBaseUrl == null
    ? null
    : normalizeRecommendationBaseUrl(raw.customBaseUrl);
  if (raw.customBaseUrl != null && !customBaseUrl) throw new Error("Invalid recommended reply settings");
  const customModel = raw.customModel == null ? null : normalizeJevModel(raw.customModel);
  if (raw.customModel != null && !customModel) throw new Error("Invalid recommended reply settings");
  const rawKey = raw.customApiKey ?? null;
  if (rawKey !== null && (rawKey.length > JEV_KEY_MAX || !RECOMMENDATION_KEY_PATTERN.test(rawKey))) {
    throw new Error("Invalid recommended reply settings");
  }
  const confirmedBaseUrl = raw.confirmedBaseUrl == null
    ? null
    : normalizeRecommendationBaseUrl(raw.confirmedBaseUrl);
  if (raw.confirmedBaseUrl != null && !confirmedBaseUrl) throw new Error("Invalid recommended reply settings");
  return {
    enabled: raw.enabled === true,
    source: raw.source === "custom" ? "custom" : "admin",
    confirmedBaseUrl,
    customBaseUrl,
    customModel,
    customApiKey: rawKey || null,
  };
}

const settingsStore = jsonStore<StoredRecommendations>(
  () => join(pluginDataPath(), "recommendations.json"),
  16 * 1024,
  parseStoredRecommendations,
  emptySettings,
  "the recommended reply settings",
);

interface RecommendationRecord {
  id: string;
  hostScope: number;
  scope: RecommendationWatchScope;
  agentId: string;
  turnId: string;
  replies: string[];
  source: RecommendationSource;
  baseUrl: string;
  createdAt: number;
  expiresAt: number;
}

interface GenerationTarget {
  source: RecommendationSource;
  baseUrl: string;
  model: string;
  apiKey: string;
  endpoint: string;
}

let settingsGeneration = 0;
let nextHostScope = 0;
const hostScopes = new WeakMap<object, number>();
const records = new Map<string, RecommendationRecord>();
const attemptedTurns = new Map<string, number>();
const generatingKeys = new Set<string>();
const currentTurns = new Map<string, string | null>();
const latestStartedTurns = new Map<string, string | null>();
const agentEpochs = new Map<string, number>();
const conversationStates = new Map<string, { version: number; agentId: string; turnId: string }>();
const endedTurnKeys = new Map<string, number>();
const changeListeners = new Set<() => void>();

function hostScopeOf(host: BotsHost): number {
  const key = host as unknown as object;
  let scope = hostScopes.get(key);
  if (scope === undefined) {
    scope = ++nextHostScope;
    hostScopes.set(key, scope);
  }
  return scope;
}

function agentKeyOf(hostScope: number, agentId: string): string {
  return JSON.stringify([hostScope, agentId]);
}

function scopeKeyOf(hostScope: number, scope: RecommendationWatchScope): string {
  return scope.kind === "private"
    ? JSON.stringify([hostScope, "private", scope.agentId])
    : JSON.stringify([hostScope, "group", scope.roomId, scope.threadId]);
}

function turnKeyOf(hostScope: number, scope: RecommendationWatchScope, agentId: string, turnId: string): string {
  return JSON.stringify([scopeKeyOf(hostScope, scope), agentId, turnId]);
}

function sameScope(left: RecommendationWatchScope, right: RecommendationWatchScope): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "private" && right.kind === "private") return left.agentId === right.agentId;
  if (left.kind === "group" && right.kind === "group") return left.roomId === right.roomId && left.threadId === right.threadId;
  return false;
}

function notifyChange(): void {
  for (const listener of [...changeListeners]) {
    try {
      listener();
    } catch {
      // Display invalidation never affects delivery or saved settings.
    }
  }
}

function invalidateResults(): void {
  settingsGeneration += 1;
  records.clear();
  notifyChange();
}

subscribeJevSettingsChange(() => {
  invalidateResults();
});

export function subscribeRecommendationsChange(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => { changeListeners.delete(listener); };
}

function pruneRecords(now = Date.now()): void {
  for (const [key, record] of records) {
    if (record.expiresAt <= now) records.delete(key);
  }
  while (records.size > RECOMMENDATION_MAX_RECORDS) {
    const oldest = [...records.entries()].sort((left, right) => left[1].createdAt - right[1].createdAt)[0];
    if (!oldest) break;
    records.delete(oldest[0]);
  }
}

function pruneAttempted(now = Date.now()): void {
  for (const [key, at] of attemptedTurns) {
    if (now - at > RECOMMENDATION_TTL_MS) attemptedTurns.delete(key);
  }
  while (attemptedTurns.size > MAX_ATTEMPTED_TURNS) {
    const oldest = attemptedTurns.keys().next().value;
    if (oldest === undefined) break;
    attemptedTurns.delete(oldest);
  }
}

function pruneEndedTurns(now = Date.now()): void {
  for (const [key, at] of endedTurnKeys) {
    if (now - at > RECOMMENDATION_TTL_MS) endedTurnKeys.delete(key);
  }
  while (endedTurnKeys.size > MAX_ENDED_TURNS) {
    const oldest = endedTurnKeys.keys().next().value;
    if (oldest === undefined) break;
    endedTurnKeys.delete(oldest);
  }
}

function touchAgentState(key: string, value: string | null | number): void {
  if (currentTurns.size > MAX_AGENT_STATES) {
    const oldest = currentTurns.keys().next().value;
    if (oldest !== undefined) currentTurns.delete(oldest);
  }
  if (agentEpochs.size > MAX_AGENT_STATES) {
    const oldest = agentEpochs.keys().next().value;
    if (oldest !== undefined) agentEpochs.delete(oldest);
  }
  if (typeof value === "string" || value === null) currentTurns.set(key, value);
  else agentEpochs.set(key, value);
}

function touchStartedTurn(key: string, turnId: string | null): void {
  if (latestStartedTurns.size > MAX_AGENT_STATES) {
    const oldest = latestStartedTurns.keys().next().value;
    if (oldest !== undefined) latestStartedTurns.delete(oldest);
  }
  latestStartedTurns.set(key, turnId);
}

function bumpAgentEpoch(key: string): number {
  const next = (agentEpochs.get(key) ?? 0) + 1;
  touchAgentState(key, next);
  return next;
}

/** Clears suggestions for an agent and marks its prior in-flight turn stale when a new turn starts. */
export function recommendationTurnStarted(host: BotsHost, agentId: string, turnId: string | null): void {
  const hostScope = hostScopeOf(host);
  const agentKey = agentKeyOf(hostScope, agentId);
  touchStartedTurn(agentKey, turnId);
  touchAgentState(agentKey, turnId);
  bumpAgentEpoch(agentKey);
  let removed = false;
  for (const [key, record] of records) {
    if (record.hostScope === hostScope && record.agentId === agentId) {
      records.delete(key);
      removed = true;
    }
  }
  if (removed) notifyChange();
}

/**
 * Marks the latest finished turn for a conversation. Any older in-flight result
 * is discarded and an earlier suggestion cannot reappear when this turn fails.
 */
export function noteRecommendationTurnEnded(
  host: BotsHost,
  scope: RecommendationWatchScope,
  agentId: string,
  turnId: string,
): number {
  const hostScope = hostScopeOf(host);
  const conversationKey = scopeKeyOf(hostScope, scope);
  const endedKey = JSON.stringify([conversationKey, agentId, turnId]);
  const now = Date.now();
  pruneEndedTurns(now);
  const existing = conversationStates.get(conversationKey);
  if (endedTurnKeys.has(endedKey)) return existing?.version ?? 0;
  endedTurnKeys.set(endedKey, now);
  pruneEndedTurns(now);
  const version = (existing?.version ?? 0) + 1;
  if (conversationStates.has(conversationKey)) conversationStates.delete(conversationKey);
  conversationStates.set(conversationKey, { version, agentId, turnId });
  while (conversationStates.size > MAX_CONVERSATION_STATES) {
    const oldest = conversationStates.keys().next().value;
    if (oldest === undefined) break;
    conversationStates.delete(oldest);
  }
  let removed = false;
  for (const [key, record] of records) {
    if (record.hostScope === hostScope && sameScope(record.scope, scope)) {
      records.delete(key);
      removed = true;
    }
  }
  if (removed) notifyChange();
  return version;
}

async function readStoredOrThrow(): Promise<StoredRecommendations> {
  try {
    return await settingsStore.read();
  } catch {
    throw new Error("Couldn't read the recommended reply settings.");
  }
}

async function readStoredSafe(): Promise<StoredRecommendations | null> {
  try {
    return await settingsStore.read();
  } catch {
    return null;
  }
}

async function resolveAdminModel(host: BotsHost): Promise<string | null> {
  let values;
  try {
    values = await host.values();
  } catch {
    return null;
  }
  if (!values) return null;
  const localServerId = await host.localServerId().catch(() => null);
  const admin = values.bots.find((bot) => bot.isAdmin && !bot.archived && (!bot.hostId || bot.hostId === localServerId));
  if (!admin) return null;
  if (admin.model) return normalizeJevModel(admin.model);
  let snapshot;
  try {
    snapshot = await host.paseo?.providers.snapshot();
  } catch {
    return null;
  }
  if (!snapshot) return null;
  const entry = providerSnapshotEntries(snapshot).find((candidate) => candidate.provider === admin.provider);
  const model = defaultModelId(entry?.models ?? []);
  return model ? normalizeJevModel(model) : null;
}

interface FollowStatus {
  target: RecommendationStatus["follow"];
  apiKey: string | null;
}

async function resolveFollowStatus(host: BotsHost): Promise<FollowStatus> {
  const gateway = await jevGatewayForRecommendations();
  let baseUrl: string | null = null;
  let apiKey: string | null = null;
  let reason: RecommendationUnavailableReason | null = null;
  if (!gateway.ok) {
    reason = "unavailable";
  } else {
    baseUrl = normalizeJevBaseUrl(gateway.baseUrl);
    apiKey = gateway.apiKey;
    if (!baseUrl) reason = "unavailable";
    else if (!apiKey) reason = "not-configured";
    else if (!normalizeRecommendationBaseUrl(baseUrl)) reason = "official-gateway";
  }
  const model = await resolveAdminModel(host);
  if (!reason && !model) reason = "missing-model";
  return {
    target: { baseUrl, model, available: reason === null, reason },
    apiKey,
  };
}

function statusOf(stored: StoredRecommendations, follow: FollowStatus): RecommendationStatus {
  const custom = {
    configured: Boolean(stored.customBaseUrl && stored.customModel && stored.customApiKey),
    baseUrl: stored.customBaseUrl,
    model: stored.customModel,
  };
  const selected = stored.source === "custom"
    ? {
        baseUrl: custom.baseUrl,
        model: custom.model,
        available: custom.configured,
        reason: (custom.configured ? null : "not-configured") as RecommendationUnavailableReason | null,
      }
    : follow.target;
  const confirmed = Boolean(selected.baseUrl && stored.confirmedBaseUrl === selected.baseUrl);
  const activeReason: RecommendationUnavailableReason | null = !selected.available
    ? selected.reason ?? "unavailable"
    : confirmed ? null : "not-confirmed";
  return {
    enabled: stored.enabled,
    source: stored.source,
    confirmedBaseUrl: stored.confirmedBaseUrl,
    follow: follow.target,
    custom,
    active: {
      baseUrl: selected.baseUrl,
      model: selected.model,
      ready: selected.available && confirmed,
      reason: activeReason,
    },
  };
}

export async function recommendationStatus(host: BotsHost): Promise<RecommendationStatus> {
  const stored = await readStoredOrThrow();
  const follow = await resolveFollowStatus(host);
  return statusOf(stored, follow);
}

async function updateStored(change: (current: StoredRecommendations) => StoredRecommendations): Promise<void> {
  try {
    await settingsStore.update((current) => ({ next: change(current), result: undefined }));
  } catch (error) {
    if (error instanceof RecommendationInputError) throw error;
    throw new Error("Couldn't update the recommended reply settings.");
  }
  invalidateResults();
}

export async function setRecommendationEnabled(host: BotsHost, enabled: boolean): Promise<RecommendationStatus> {
  if (typeof enabled !== "boolean") throw new Error("Choose a valid recommended reply setting.");
  if (enabled) {
    const status = await recommendationStatus(host);
    if (!status.active.ready) throw new Error("Confirm a ready recommendation gateway before enabling recommended replies.");
  }
  await updateStored((current) => ({ ...current, enabled }));
  return recommendationStatus(host);
}

export async function setRecommendationSource(host: BotsHost, input: string): Promise<RecommendationStatus> {
  if (input !== "admin" && input !== "custom") throw new Error("Choose a valid recommendation source.");
  const current = await readStoredOrThrow();
  if (current.source !== input) {
    await updateStored((stored) => ({ ...stored, source: input, enabled: false, confirmedBaseUrl: null }));
  }
  return recommendationStatus(host);
}

export interface RecommendationCustomInput {
  baseUrl: string;
  model: string;
  apiKey?: string;
}

export async function saveRecommendationCustom(host: BotsHost, input: RecommendationCustomInput): Promise<RecommendationStatus> {
  const baseUrl = normalizeRecommendationBaseUrl(input.baseUrl);
  if (!baseUrl) {
    if (isOfficialRecommendationBaseUrl(input.baseUrl)) throw new Error("Official System One addresses can't be used for recommended replies.");
    throw new Error("Enter a valid OpenAI-compatible gateway URL.");
  }
  const model = normalizeJevModel(input.model);
  if (!model) throw new Error("Enter a valid model.");
  const rawKey = input.apiKey?.trim() ?? "";
  if (rawKey && (rawKey.length > JEV_KEY_MAX || !RECOMMENDATION_KEY_PATTERN.test(rawKey))) {
    throw new Error("Enter a valid API key.");
  }
  await updateStored((current) => {
    let key = current.customApiKey;
    if (rawKey) {
      key = rawKey;
    } else {
      if (!key) throw new RecommendationInputError("Enter an API key.");
      if (current.customBaseUrl !== baseUrl) throw new RecommendationInputError("Enter the API key again when changing the base URL.");
    }
    return {
      ...current,
      customBaseUrl: baseUrl,
      customModel: model,
      customApiKey: key,
      ...(current.source === "custom" ? { enabled: false, confirmedBaseUrl: null } : {}),
    };
  });
  return recommendationStatus(host);
}

export async function removeRecommendationCustom(host: BotsHost): Promise<RecommendationStatus> {
  const current = await readStoredOrThrow();
  if (current.customBaseUrl || current.customModel || current.customApiKey) {
    await updateStored((stored) => ({
      ...stored,
      customBaseUrl: null,
      customModel: null,
      customApiKey: null,
      ...(stored.source === "custom" ? { enabled: false, confirmedBaseUrl: null } : {}),
    }));
  }
  return recommendationStatus(host);
}

export async function confirmRecommendationGateway(host: BotsHost, baseUrlInput: string): Promise<RecommendationStatus> {
  const requested = normalizeRecommendationBaseUrl(baseUrlInput);
  if (!requested) throw new Error("Enter a valid gateway URL.");
  const status = await recommendationStatus(host);
  if (!status.active.baseUrl || status.active.baseUrl !== requested || !(status.active.ready || status.active.reason === "not-confirmed")) {
    if (status.active.baseUrl && status.active.baseUrl !== requested) {
      throw new Error("The gateway address changed. Review and confirm the current address.");
    }
    throw new Error("The recommendation gateway isn't ready.");
  }
  await updateStored((current) => ({ ...current, confirmedBaseUrl: requested }));
  return recommendationStatus(host);
}

async function activeGenerationTarget(host: BotsHost): Promise<GenerationTarget | null> {
  const initial = await readStoredSafe();
  if (!initial || !initial.enabled || !initial.confirmedBaseUrl) return null;
  const source = initial.source;
  let baseUrl: string | null;
  let model: string | null;
  let apiKey: string | null;
  if (source === "custom") {
    baseUrl = initial.customBaseUrl;
    model = initial.customModel;
    apiKey = initial.customApiKey;
  } else {
    const gateway = await jevGatewayForRecommendations();
    if (!gateway.ok || !gateway.apiKey) return null;
    const normalizedGateway = normalizeRecommendationBaseUrl(gateway.baseUrl);
    if (!normalizedGateway || initial.confirmedBaseUrl !== normalizedGateway) return null;
    const adminModel = await resolveAdminModel(host);
    if (!adminModel) return null;
    const gatewayAfter = await jevGatewayForRecommendations();
    if (!gatewayAfter.ok || gatewayAfter.apiKey !== gateway.apiKey || gatewayAfter.baseUrl !== gateway.baseUrl) return null;
    baseUrl = normalizedGateway;
    model = adminModel;
    apiKey = gateway.apiKey;
  }
  const latest = await readStoredSafe();
  if (!latest || !latest.enabled || latest.source !== source) return null;
  if (source === "custom" && (latest.customBaseUrl !== baseUrl || latest.customModel !== model || latest.customApiKey !== apiKey)) return null;
  if (!baseUrl || !model || !apiKey) return null;
  const normalizedBase = normalizeRecommendationBaseUrl(baseUrl);
  const normalizedModel = normalizeJevModel(model);
  if (!normalizedBase || !normalizedModel || latest.confirmedBaseUrl !== normalizedBase) return null;
  const endpoint = recommendationChatCompletionsEndpoint(normalizedBase);
  if (!endpoint) return null;
  return { source, baseUrl: normalizedBase, model: normalizedModel, apiKey, endpoint };
}

function sameTarget(left: GenerationTarget, right: GenerationTarget): boolean {
  return left.source === right.source
    && left.baseUrl === right.baseUrl
    && left.model === right.model
    && left.apiKey === right.apiKey
    && left.endpoint === right.endpoint;
}

function recommendationSourceText(reply: string, entries: readonly TurnEntry[]): string | null {
  if (isInternalJevMessageText(reply)) return null;
  const facts = factsFromEntries(entries as unknown as Parameters<typeof factsFromEntries>[0]);
  if (!facts || facts.peer) return null;
  for (const entry of entries) {
    const item = entry.item;
    if (!item) continue;
    if (item.type === "plugin") return null;
    const name = typeof item.name === "string" ? item.name : "";
    const tool = name ? botToolName(name) : null;
    if (item.type === "tool_call" && tool && CARD_TOOLS.has(tool)) return null;
    if (item.type === "user_message") {
      const text = typeof item.text === "string" ? item.text : "";
      const clientMessageId = typeof item.clientMessageId === "string" ? item.clientMessageId : null;
      const messageId = typeof item.messageId === "string" ? item.messageId : null;
      if (
        isInternalJevMessageText(text)
        || isInternalRouteMessageIdExcluded(clientMessageId, messageId)
        || isRouteHistoryMessageIdExcluded(clientMessageId, messageId)
      ) return null;
    }
  }
  return sanitizeJevReplyText(reply, 1200).trim() || null;
}

function storeRecord(record: RecommendationRecord): void {
  pruneRecords();
  for (const [key, existing] of records) {
    if (existing.hostScope === record.hostScope && sameScope(existing.scope, record.scope)) records.delete(key);
  }
  records.set(turnKeyOf(record.hostScope, record.scope, record.agentId, record.turnId), record);
  pruneRecords();
  notifyChange();
}

/** Detached after a completed normal reply; failures stay silent and never affect delivery. */
export async function recommendFinishedTurn(
  host: BotsHost,
  input: {
    scope: RecommendationWatchScope;
    agentId: string;
    turnId: string;
    reply: string;
    entries: readonly TurnEntry[];
  },
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const hostScope = hostScopeOf(host);
  const agentKey = agentKeyOf(hostScope, input.agentId);
  const started = latestStartedTurns.get(agentKey);
  if (started !== undefined && started !== null && started !== input.turnId) return;
  const conversationKey = scopeKeyOf(hostScope, input.scope);
  let conversation = conversationStates.get(conversationKey);
  if (!conversation || conversation.agentId !== input.agentId || conversation.turnId !== input.turnId) {
    const endedKey = JSON.stringify([conversationKey, input.agentId, input.turnId]);
    if (endedTurnKeys.has(endedKey)) return;
    noteRecommendationTurnEnded(host, input.scope, input.agentId, input.turnId);
    conversation = conversationStates.get(conversationKey);
  }
  if (!conversation || conversation.agentId !== input.agentId || conversation.turnId !== input.turnId) return;
  if (currentTurns.get(agentKey) !== input.turnId) {
    touchAgentState(agentKey, input.turnId);
    bumpAgentEpoch(agentKey);
  }
  const tracked = currentTurns.get(agentKey);
  if (tracked !== input.turnId) return;
  const conversationVersion = conversation.version;
  const conversationCurrent = () => {
    const current = conversationStates.get(conversationKey);
    return !!current && current.version === conversationVersion && current.agentId === input.agentId && current.turnId === input.turnId;
  };
  const epoch = agentEpochs.get(agentKey) ?? 0;
  const sourceText = recommendationSourceText(input.reply, input.entries);
  if (!sourceText) return;
  const now = Date.now();
  pruneRecords(now);
  pruneAttempted(now);
  const key = turnKeyOf(hostScope, input.scope, input.agentId, input.turnId);
  if (records.has(key) || attemptedTurns.has(key) || generatingKeys.has(key)) return;
  attemptedTurns.set(key, now);
  pruneAttempted(now);
  generatingKeys.add(key);
  const generation = settingsGeneration;
  try {
    const target = await activeGenerationTarget(host);
    if (!target) return;
    if (!conversationCurrent()) return;
    if (settingsGeneration !== generation || agentEpochs.get(agentKey) !== epoch || currentTurns.get(agentKey) !== input.turnId) return;
    const request = buildRecommendationRequest(target.model, sourceText);
    if (!request) return;
    const response = await postBoundedJson(target.endpoint, target.apiKey, request, fetchImpl);
    if (!response.ok) return;
    const replies = inspectRecommendationAnswer(response.json);
    if (!replies) return;
    const after = await activeGenerationTarget(host);
    if (!after || !sameTarget(target, after)) return;
    if (!conversationCurrent()) return;
    if (settingsGeneration !== generation || agentEpochs.get(agentKey) !== epoch || currentTurns.get(agentKey) !== input.turnId) return;
    const createdAt = Date.now();
    storeRecord({
      id: randomUUID(),
      hostScope,
      scope: input.scope,
      agentId: input.agentId,
      turnId: input.turnId,
      replies,
      source: target.source,
      baseUrl: target.baseUrl,
      createdAt,
      expiresAt: createdAt + RECOMMENDATION_TTL_MS,
    });
  } catch {
    // Silent by design: suggestions are best-effort and never block or log user data.
  } finally {
    generatingKeys.delete(key);
  }
}

async function currentWatchEvent(host: BotsHost, scope: RecommendationWatchScope): Promise<RecommendationWatchEvent> {
  const stored = await readStoredSafe();
  if (!stored || !stored.enabled) return { enabled: false, suggestion: null };
  const hostScope = hostScopeOf(host);
  const now = Date.now();
  pruneRecords(now);
  const matches = [...records.values()]
    .filter((record) =>
      record.hostScope === hostScope
      && sameScope(record.scope, scope)
      && record.expiresAt > now
      && record.source === stored.source
      && record.baseUrl === stored.confirmedBaseUrl)
    .sort((left, right) => right.createdAt - left.createdAt);
  const record = matches[0];
  return {
    enabled: true,
    suggestion: record
      ? {
          id: record.id,
          agentId: record.agentId,
          turnId: record.turnId,
          replies: record.replies,
          expiresAt: record.expiresAt,
        }
      : null,
  };
}

/** Pushes the latest suggestion for one private chat or group topic, clearing on settings/state changes or expiry. */
export function watchRecommendations(
  host: BotsHost,
  scope: RecommendationWatchScope,
  signal: AbortSignal,
  push: (event: RecommendationWatchEvent) => Promise<unknown>,
): void {
  if (signal.aborted) return;
  let last = "";
  let running = false;
  let dirty = false;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleExpiry = () => {
    if (expiryTimer) clearTimeout(expiryTimer);
    expiryTimer = undefined;
    if (signal.aborted) return;
    const hostScope = hostScopeOf(host);
    const now = Date.now();
    let soonest = Number.POSITIVE_INFINITY;
    for (const record of records.values()) {
      if (record.hostScope === hostScope && sameScope(record.scope, scope) && record.expiresAt > now) {
        soonest = Math.min(soonest, record.expiresAt);
      }
    }
    if (!Number.isFinite(soonest)) return;
    expiryTimer = setTimeout(() => {
      expiryTimer = undefined;
      void emit();
    }, Math.max(0, soonest - now) + 1);
    expiryTimer.unref?.();
  };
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
        const event = await currentWatchEvent(host, scope);
        const key = JSON.stringify(event);
        if (key !== last && !signal.aborted) {
          await push(event);
          last = key;
        }
      } while (dirty && !signal.aborted);
    } catch {
      // Display failures never affect delivery; a later change retries.
    } finally {
      running = false;
      scheduleExpiry();
    }
  };
  const stop = subscribeRecommendationsChange(() => { void emit(); });
  signal.addEventListener("abort", () => {
    if (expiryTimer) clearTimeout(expiryTimer);
    expiryTimer = undefined;
    stop();
  }, { once: true });
  void emit();
}
