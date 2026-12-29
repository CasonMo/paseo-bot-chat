import { randomBytes } from "node:crypto";
import {
  JEV_DEBUG_MAX_RECORDS,
  JEV_DEBUG_TTL_MS,
  JEV_FALLBACK_OPTION,
  JEV_MAX_OPTIONS,
  JEV_MODEL_MAX,
  JevDebugDecisionSchema,
  type JevDebugDecision,
  type JevDebugFallbackReason,
  type JevRouteFailureReason,
} from "../shared/room-routing";
import { t } from "./i18n";

export interface JevDebugExternalOrigin {
  platform: "wecom" | "feishu";
  account: string;
  externalChatId: string;
  targetKind: string;
  targetId: string;
}

interface JevDebugCandidateInternal {
  option: string;
  botId: string;
  name: string;
  dutyConfigured: boolean;
}

export interface JevDebugRecord {
  traceId: string;
  roomId: string;
  threadId: string;
  createdAt: number;
  expiresAt: number;
  epoch: number;
  model: string;
  elapsedMs: number;
  candidates: JevDebugCandidateInternal[];
  selected: string | null;
  selectedBotId: string | null;
  confidence: number | null;
  outcome: JevRouteFailureReason | "ok";
  ownerIds: string[];
  clientMessageId: string | null;
  recipientBotId: string | null;
  external: JevDebugExternalOrigin | null;
  view: JevDebugDecision | null;
}

let epoch = 0;
const records = new Map<string, JevDebugRecord>();
const byMessage = new Map<string, string>();
const listeners = new Set<() => void>();
let expiryTimer: ReturnType<typeof setTimeout> | undefined;

function messageKey(roomId: string, threadId: string, clientMessageId: string): string {
  return `${roomId}\u0000${threadId}\u0000${clientMessageId}`;
}

/** Removes control characters and clamps length; plain text and model IDs keep underscores and hyphens. */
function safeInline(value: string | null | undefined, maxChars: number): string {
  const cleaned = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  let result = "";
  for (const char of cleaned) {
    if (result.length + char.length > maxChars) break;
    result += char;
  }
  return result;
}

/** Rich-text channel boundaries (WeCom markdown, Feishu lark_md) escape markup there, not in stored plain text. */
export function escapeJevDebugMarkdown(text: string): string {
  return text.replace(/[\\`*_[\]~|<>]/g, (char) => `\\${char}`);
}

function notify(): void {
  for (const listener of listeners) {
    try { listener(); } catch { /* display failures never affect delivery */ }
  }
}

function removeRecord(traceId: string): boolean {
  const record = records.get(traceId);
  if (!record) return false;
  records.delete(traceId);
  if (record.clientMessageId) {
    const key = messageKey(record.roomId, record.threadId, record.clientMessageId);
    if (byMessage.get(key) === traceId) byMessage.delete(key);
  }
  return record.view !== null;
}

function pruneExpired(now: number): boolean {
  let changed = false;
  for (const [traceId, record] of records) {
    if (record.expiresAt <= now) changed = removeRecord(traceId) || changed;
  }
  return changed;
}

function scheduleExpiry(): void {
  if (expiryTimer) clearTimeout(expiryTimer);
  expiryTimer = undefined;
  let next = Number.POSITIVE_INFINITY;
  for (const record of records.values()) next = Math.min(next, record.expiresAt);
  if (!Number.isFinite(next)) return;
  expiryTimer = setTimeout(() => {
    expiryTimer = undefined;
    if (pruneExpired(Date.now())) notify();
    scheduleExpiry();
  }, Math.max(0, next - Date.now()));
  expiryTimer.unref?.();
}

export function newJevDebugTraceId(): string {
  return randomBytes(12).toString("base64url");
}

export function currentJevDebugEpoch(): number {
  return epoch;
}

export function clearJevDebug(): void {
  records.clear();
  byMessage.clear();
  if (expiryTimer) clearTimeout(expiryTimer);
  expiryTimer = undefined;
  epoch += 1;
  notify();
}

export function subscribeJevDebugChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

interface JevDebugDecisionInput {
  epoch: number;
  traceId: string;
  roomId: string;
  threadId: string;
  model: string;
  elapsedMs: number;
  candidates: readonly { option: string; botId: string; name: string; dutyConfigured: boolean }[];
  selected: string | null;
  selectedBotId: string | null;
  confidence: number | null;
  outcome: JevRouteFailureReason | "ok";
  ownerIds: readonly string[];
}

export function recordJevDebugDecision(input: JevDebugDecisionInput): boolean {
  if (input.epoch !== epoch) return false;
  const now = Date.now();
  let removedConfirmed = pruneExpired(now);
  while (records.size >= JEV_DEBUG_MAX_RECORDS) {
    let oldest: JevDebugRecord | null = null;
    for (const record of records.values()) {
      if (!oldest || record.createdAt < oldest.createdAt) oldest = record;
    }
    if (!oldest) break;
    removedConfirmed = removeRecord(oldest.traceId) || removedConfirmed;
  }
  const selected = input.selected === JEV_FALLBACK_OPTION || /^option_(?:[1-9]|[1-9]\d|1\d\d|2[0-4]\d|25[0-4])$/.test(input.selected ?? "")
    ? input.selected
    : null;
  const record: JevDebugRecord = {
    traceId: input.traceId,
    roomId: input.roomId,
    threadId: input.threadId,
    createdAt: now,
    expiresAt: now + JEV_DEBUG_TTL_MS,
    epoch,
    model: safeInline(input.model, JEV_MODEL_MAX),
    elapsedMs: Math.max(0, Math.min(600_000, Math.round(input.elapsedMs))),
    candidates: input.candidates.slice(0, JEV_MAX_OPTIONS - 1).map((candidate) => ({
      option: candidate.option,
      botId: candidate.botId,
      name: safeInline(candidate.name, 40),
      dutyConfigured: candidate.dutyConfigured,
    })),
    selected,
    selectedBotId: selected && selected !== JEV_FALLBACK_OPTION ? input.selectedBotId : null,
    confidence: typeof input.confidence === "number" && Number.isFinite(input.confidence)
      ? Math.min(1, Math.max(0, input.confidence))
      : null,
    outcome: input.outcome,
    ownerIds: [...new Set(input.ownerIds.filter(Boolean))].slice(0, 8),
    clientMessageId: null,
    recipientBotId: null,
    external: null,
    view: null,
  };
  records.set(record.traceId, record);
  scheduleExpiry();
  if (removedConfirmed) notify();
  return true;
}

export function getJevDebugRecord(traceId: string): JevDebugRecord | null {
  pruneExpired(Date.now());
  const record = records.get(traceId);
  return record && record.epoch === epoch ? record : null;
}

export function listJevDebugDecisions(roomId: string, threadId: string): JevDebugDecision[] {
  pruneExpired(Date.now());
  return [...records.values()]
    .filter((record) => record.roomId === roomId && record.threadId === threadId && record.view)
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(-JEV_DEBUG_MAX_RECORDS)
    .map((record) => record.view!);
}

function fallbackReasonFor(outcome: JevRouteFailureReason | "ok"): JevDebugFallbackReason {
  if (outcome === "ok") return "target-unavailable";
  switch (outcome) {
    case "fallback": return "cannot_route";
    case "low-confidence": return "low-confidence";
    case "timeout": return "timeout";
    case "invalid":
    case "unknown-choice": return "invalid";
    case "target-unavailable": return "target-unavailable";
    case "unavailable":
    case "not-enabled":
    case "not-configured": return "unavailable";
    default: return "failure";
  }
}

interface JevDebugConfirmation {
  clientMessageId: string;
  recipientBotId: string;
  recipientName: string;
  external?: JevDebugExternalOrigin;
}

function sameOrigin(a: JevDebugExternalOrigin, b: JevDebugExternalOrigin): boolean {
  return a.platform === b.platform && a.account === b.account && a.externalChatId === b.externalChatId &&
    a.targetKind === b.targetKind && a.targetId === b.targetId;
}

export function confirmJevDebugRecord(
  record: JevDebugRecord,
  input: JevDebugConfirmation,
): { decision: JevDebugDecision; created: boolean } | null {
  if (record.epoch !== epoch || records.get(record.traceId) !== record) return null;
  if (record.expiresAt <= Date.now()) {
    if (removeRecord(record.traceId)) notify();
    return null;
  }
  if (record.external && (!input.external || !sameOrigin(record.external, input.external))) return null;
  if (record.view) {
    if (record.clientMessageId !== input.clientMessageId || record.recipientBotId !== input.recipientBotId) return null;
    return { decision: record.view, created: false };
  }
  if (byMessage.has(messageKey(record.roomId, record.threadId, input.clientMessageId))) return null;
  const matchesPick = record.outcome === "ok" && record.selectedBotId !== null && record.selectedBotId === input.recipientBotId;
  const fallback = !matchesPick;
  const fallbackReason = fallback ? fallbackReasonFor(record.outcome) : null;
  const view = JevDebugDecisionSchema.safeParse({
    clientMessageId: input.clientMessageId,
    candidates: record.candidates.map(({ option, name, dutyConfigured }) => ({ option, name, dutyConfigured })),
    selected: record.selected,
    confidence: record.confidence,
    elapsedMs: record.elapsedMs,
    model: record.model,
    recipientName: safeInline(input.recipientName, 40),
    fallback,
    fallbackReason,
  });
  if (!view.success) return null;
  record.clientMessageId = input.clientMessageId;
  record.recipientBotId = input.recipientBotId;
  record.external = input.external ?? null;
  record.view = view.data;
  byMessage.set(messageKey(record.roomId, record.threadId, input.clientMessageId), record.traceId);
  scheduleExpiry();
  notify();
  return { decision: view.data, created: true };
}

const FALLBACK_LABELS: Record<JevDebugFallbackReason, string> = {
  cannot_route: "cannot route",
  "low-confidence": "low confidence",
  invalid: "invalid response",
  failure: "failure",
  timeout: "timeout",
  "target-unavailable": "target unavailable",
  unavailable: "configuration changed",
};

const CARD_DETAIL_BUDGET_BYTES = 3200;

export function jevDebugRecipientLabel(view: Pick<JevDebugDecision, "recipientName" | "fallback" | "fallbackReason">): string {
  const name = view.recipientName || t("Member");
  const reason = view.fallback && view.fallbackReason ? t(FALLBACK_LABELS[view.fallbackReason]) : null;
  return reason ? t("Jev → {{name}} (fallback: {{reason}})", { name, reason }) : t("Jev → {{name}}", { name });
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let result = "";
  let used = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, "utf8");
    if (used + size > maxBytes) break;
    result += char;
    used += size;
  }
  return result;
}

function formatJevDebugDetails(view: JevDebugDecision, platform: JevDebugExternalOrigin["platform"]): string {
  const fixed = [
    jevDebugRecipientLabel(view),
    t("Selected: {{option}}", { option: view.selected ?? t("Unknown") }),
    t("Confidence: {{confidence}}", { confidence: view.confidence ?? t("Unknown") }),
    t("Elapsed: {{ms}} ms", { ms: view.elapsedMs }),
    t("Model: {{model}}", { model: view.model }),
    t("Fallback: {{value}}", { value: view.fallback ? t("Yes") : t("No") }),
    ...(view.fallback && view.fallbackReason ? [t("Reason: {{reason}}", { reason: t(FALLBACK_LABELS[view.fallbackReason]) })] : []),
  ].join("\n");
  const count = view.candidates.length;
  const bytes = (text: string) => Buffer.byteLength(platform === "wecom" ? escapeJevDebugMarkdown(text) : text, "utf8");
  const omitted = (remaining: number) => t("…See {{count}} more in Bot Chat.", { count: remaining });
  const included = [fixed, count ? t("Candidates ({{count}}):", { count }) : t("Candidates: none")];
  let used = bytes(included.join("\n"));
  for (const [index, candidate] of view.candidates.entries()) {
    const name = candidate.name || t("Member");
    const line = `${candidate.option} → ${candidate.dutyConfigured ? name : t("{{name}} (duties not configured)", { name })}`;
    const remaining = count - index - 1;
    const suffixBytes = remaining > 0 ? bytes(omitted(remaining)) + 1 : 0;
    const lineBytes = bytes(line) + 1;
    if (used + lineBytes + suffixBytes > CARD_DETAIL_BUDGET_BYTES) {
      included.push(omitted(remaining + 1));
      break;
    }
    included.push(line);
    used += lineBytes;
  }
  return truncateUtf8(included.join("\n"), CARD_DETAIL_BUDGET_BYTES);
}

export function getJevDebugCardDetails(traceId: string): string | null {
  const record = getJevDebugRecord(traceId);
  if (!record?.view || !record.external) return null;
  return formatJevDebugDetails(record.view, record.external.platform);
}
