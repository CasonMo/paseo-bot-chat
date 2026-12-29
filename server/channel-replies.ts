import { t } from "./i18n";
import { join } from "node:path";
import { z } from "zod";
import { lastTurn } from "../shared/activity";
import { ChannelPlatformSchema } from "../shared/channels";
import { pluginDataPath } from "./bot-home";
import type { BotsHost } from "./host";
import { jsonStore } from "./json-store";
import { findTurnEntries, readRecentWholeTurns, turnMessageIds, type TimelineCursor, type TurnEntry } from "./turn-reader";

const RETENTION_MS = 24 * 3600_000;
const Route = z.object({
  platform: ChannelPlatformSchema,
  revision: z.string().uuid().optional(),
  account: z.string(),
  externalChatId: z.string(),
  agentId: z.string(),
  messageId: z.string(),
  recipient: z.string().optional(),
  memberName: z.string().optional(),
  skipExplicit: z.boolean().optional(),
});
export type ReplyRoute = z.infer<typeof Route>;
const RecordSchema = Route.extend({
  createdAt: z.number(),
  settled: z.boolean(),
  submitted: z.boolean().optional(),
  turnId: z.string().optional(),
  outcome: z.enum(["completed", "failed", "canceled"]).optional(),
});
type ReplyRecord = z.infer<typeof RecordSchema>;
const records = z.array(RecordSchema);
const journal = jsonStore<ReplyRecord[]>(
  () => join(pluginDataPath(), "channel-replies.json"),
  16 * 1024 * 1024, records.parse, () => [], "external reply records",
);

function key(route: ReplyRoute): string {
  return JSON.stringify([route.recipient ?? route.agentId, route.messageId, route.platform, route.account, route.externalChatId, route.revision]);
}

function belongsTo(entries: TurnEntry[], messageId: string) {
  return turnMessageIds(entries).includes(messageId);
}

/** Only routing metadata is persisted. Read the text again from the exact
 * originating turn, even when waitForFinish returned another turn's answer. */
export class ChannelReplies {
  private readonly pending = new Map<string, ReplyRecord>();
  private readonly sending = new Map<string, Promise<boolean>>();
  private readonly cursors = new Map<string, TimelineCursor>();
  private readonly waiting = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  private retrying?: Promise<void>;

  constructor(private readonly host: BotsHost, private readonly send: (route: ReplyRoute, text: string) => Promise<void>) {}

  async start(telegramRevision?: string) {
    const stale = (route: ReplyRoute) => route.platform === "telegram" && (!telegramRevision || telegramRevision !== route.revision);
    for (const entry of await this.prune(stale)) {
      if (!entry.settled) this.pending.set(key(entry), entry);
    }
    this.timer = setInterval(() => this.retry(), 30_000);
    this.timer.unref?.();
    this.retry();
  }

  async stop() {
    clearInterval(this.timer);
    await this.retrying;
    await Promise.allSettled(this.sending.values());
  }

  private retry() {
    if (this.retrying || !this.pending.size || !this.host.paseo) return;
    this.retrying = this.recover().catch(() => {
      console.warn("Bot Chat could not recover pending external replies.");
    }).finally(() => { this.retrying = undefined; });
  }

  private async prune(drop?: (route: ReplyRoute) => boolean) {
    const cutoff = Date.now() - RETENTION_MS;
    return journal.update((current) => {
      const keep = current.filter((record) => record.createdAt > cutoff && !drop?.(record));
      return { next: keep.length === current.length ? undefined : keep, result: keep };
    });
  }

  async forget(platform: ReplyRoute["platform"], account: string) {
    const matches = (route: ReplyRoute) => route.platform === platform && (platform === "telegram" || route.account === account);
    await this.prune(matches);
    for (const [id, entry] of this.pending) if (matches(entry)) this.remove(id);
  }

  private remove(id: string) {
    this.pending.delete(id);
    this.waiting.delete(id);
    this.cursors.delete(id);
  }

  private async recover() {
    for (const [id, entry] of this.pending) {
      if (entry.createdAt <= Date.now() - RETENTION_MS) {
        this.remove(id);
        await this.prune();
        continue;
      }
      if (this.waiting.has(id) || this.sending.has(id)) continue;
      if (!entry.turnId) {
        const snapshot = await this.host.requirePaseo().agents.ref(entry.agentId).refresh?.().catch(() => null);
        if (snapshot?.agent.status !== "idle" || snapshot.agent.activeTurn || snapshot.agent.pendingPermissions?.length) continue;
      }
      await this.deliver(entry).catch(() => {});
    }
  }

  private async save(entry: ReplyRecord) {
    const id = key(entry);
    await journal.update((current) => {
      const index = current.findIndex((record) => key(record) === id && record.createdAt === entry.createdAt);
      if (index < 0 || current[index]!.settled) return { result: undefined };
      current[index] = entry;
      return { next: current, result: undefined };
    });
    if (entry.settled) this.remove(id);
  }

  /** Any recipient already reserved this inbound message within retention (survives manager rebuilds). */
  async accepted(platform: ReplyRoute["platform"], account: string, externalChatId: string, messageId: string): Promise<boolean> {
    const cutoff = Date.now() - RETENTION_MS;
    const records = await journal.read();
    return records.some((record) =>
      record.createdAt > cutoff && record.platform === platform && record.account === account &&
      record.externalChatId === externalChatId && record.messageId === messageId,
    );
  }

  /** Reserve before sending. Only the primary recipient owns the inbound
   * reply stream. Other room members reply using the saved channel route. */
  async reserve(route: ReplyRoute, primary = false, valid?: () => boolean): Promise<boolean> {
    const id = key(route);
    const entry = RecordSchema.parse({ ...route, createdAt: Date.now(), settled: false, submitted: route.revision && valid ? false : undefined });
    const created = await journal.update((current) => {
      if (valid && !valid()) return { result: false };
      const recent = current.filter((record) => record.createdAt > entry.createdAt - RETENTION_MS);
      const previous = recent.find((record) => key(record) === id);
      if (previous) {
        if (previous.submitted !== false || previous.turnId || previous.settled || previous.agentId !== route.agentId || this.waiting.has(id)) return { result: false };
        return { result: true };
      }
      return { next: [...recent, entry], result: true };
    });
    if (created) {
      if (!this.pending.has(id)) this.pending.set(id, entry);
      if (primary) this.waiting.add(id);
    }
    return created;
  }

  async submitted(route: ReplyRoute): Promise<void> {
    const entry = this.pending.get(key(route));
    if (entry?.submitted !== false) return;
    entry.submitted = true;
    await this.save(entry);
  }

  /** Only inherit the route of one known parent prompt. */
  async followRelay(source: string, prompts: string[], agentId: string, messageId: string, memberName: string) {
    if (prompts.length !== 1) return;
    const parent = (await journal.read()).find((record) =>
      record.agentId === source && record.messageId === prompts[0] && record.memberName &&
      record.createdAt > Date.now() - RETENTION_MS,
    );
    if (!parent) return;
    const { platform, account, externalChatId, revision } = parent;
    await this.reserve({ platform, account, externalChatId, revision, agentId, messageId, memberName, skipExplicit: true });
  }

  release(route: ReplyRoute) {
    const id = key(route);
    const entry = this.pending.get(id);
    if (this.waiting.delete(id) && entry?.turnId) void this.deliver(entry).catch(() => {});
  }

  async finished(agentId: string, turnId?: string | null, outcome?: ReplyRecord["outcome"]) {
    const candidates = [...this.pending.values()].filter((entry) => entry.agentId === agentId);
    if (!candidates.length) return;
    const exact = turnId ? await findTurnEntries(this.host, agentId, turnId) : null;
    for (const entry of candidates) {
      if (exact && (exact.status !== "found" || !belongsTo(exact.entries, entry.messageId))) continue;
      if (turnId && entry.turnId && entry.turnId !== turnId) continue;
      if (turnId && (!entry.turnId || (outcome && !entry.outcome))) {
        entry.turnId = turnId;
        entry.outcome = outcome;
        await this.save(entry);
      }
      if (!this.waiting.has(key(entry))) await this.deliver(entry, undefined, exact?.status === "found" ? exact.entries : undefined);
    }
  }

  async complete(route: ReplyRoute, reply?: (text: string) => Promise<void>): Promise<boolean> {
    const entry = this.pending.get(key(route));
    this.waiting.delete(key(route));
    return entry ? this.deliver(entry, reply) : true;
  }

  private async lookup(entry: ReplyRecord): Promise<TurnEntry[] | null> {
    const id = key(entry);
    const recent = await readRecentWholeTurns(this.host, entry.agentId, { cursor: this.cursors.get(id) });
    if (recent.status !== "ok") return null;
    const match = recent.turns.find((turn) =>
      (!entry.turnId || entry.turnId === turn.turnId) && belongsTo(turn.entries, entry.messageId),
    );
    if (!match && recent.nextCursor) this.cursors.set(id, recent.nextCursor);
    else this.cursors.delete(id);
    if (!match) return null;
    if (!entry.turnId) {
      entry.turnId = match.turnId;
      await this.save(entry);
    }
    return match.entries;
  }

  private deliver(entry: ReplyRecord, reply?: (text: string) => Promise<void>, exact?: TurnEntry[]): Promise<boolean> {
    const id = key(entry);
    const active = this.sending.get(id);
    if (active) return active;
    if (!this.pending.has(id)) return Promise.resolve(true);
    const work = this.deliverOnce(entry, reply, exact).finally(() => this.sending.delete(id));
    this.sending.set(id, work);
    return work;
  }

  private async deliverOnce(entry: ReplyRecord, reply?: (text: string) => Promise<void>, exact?: TurnEntry[]): Promise<boolean> {
    const entries = exact ?? await this.lookup(entry);
    if (!entries || this.pending.get(key(entry)) !== entry) return false;
    const last = lastTurn(entries.map(({ item }) => item));
    const text = entry.outcome === "failed" ? t("Task failed. Check Paseo for details.")
      : entry.outcome === "canceled" ? t("Task stopped.") : last.reply.trim();
    const explicit = entry.skipExplicit && last.tools.includes("bots/send_external_message");
    if (!explicit) {
      if (!text) return false;
      const body = entry.memberName ? "🤖 " + entry.memberName + "\n" + text : text;
      if (reply) await reply(body);
      else await this.send(entry, body);
    }
    await this.save({ ...entry, settled: true });
    return true;
  }
}
