import type { ComposerAttachment } from "../../../shared/attachments";
import type { QuotedMessage } from "../quote";
import type { DraftStorage } from "../../device-store";
import { draftsJsonWithinLimits, isDraftEmpty, parseDrafts, type ComposerDraft } from "./logic";

const DRAFTS_KEY = "@paseo-bot-chat:composer-drafts";
const MAX_TOMBSTONES = 200;

interface Mirror {
  drafts: Record<string, ComposerDraft>;
  deleted: Map<string, number>;
  at: number;
}

function parseMirror(raw: string | null | undefined): Mirror {
  if (!raw) return { drafts: {}, deleted: new Map(), at: 0 };
  try {
    const parsed = JSON.parse(raw) as { version?: unknown; drafts?: unknown; deleted?: unknown; updatedAt?: unknown } | null;
    if (parsed && typeof parsed === "object" && parsed.version === 2 && parsed.drafts && typeof parsed.drafts === "object") {
      const deleted = new Map<string, number>();
      if (parsed.deleted && typeof parsed.deleted === "object" && !Array.isArray(parsed.deleted)) {
        for (const [key, value] of Object.entries(parsed.deleted)) if (typeof value === "number" && Number.isFinite(value)) deleted.set(key, value);
      }
      return {
        drafts: parseDrafts(JSON.stringify(parsed.drafts)),
        deleted,
        at: typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0,
      };
    }
  } catch {
    // Fall through to the legacy plain draft map.
  }
  return { drafts: parseDrafts(raw), deleted: new Map(), at: 0 };
}

/** Durable drafts with explicit pre-hydration deletions. */
export class ComposerDraftStore {
  private drafts: Record<string, ComposerDraft>;
  private deleted: Map<string, number>;
  private mirrorAt: number;
  private touched = new Set<string>();
  private loaded = false;
  private loading: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<void> | null = null;
  private listeners = new Set<() => void>();

  constructor(private readonly storage: DraftStorage) {
    const mirror = parseMirror(storage.readItemSync(DRAFTS_KEY));
    this.drafts = mirror.drafts;
    this.deleted = mirror.deleted;
    this.mirrorAt = mirror.at;
    storage.subscribe(() => { if (!this.loaded) void this.load().catch(() => {}); });
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  load(): Promise<void> {
    if (this.loaded) return Promise.resolve();
    this.loading ??= this.storage.readItem(DRAFTS_KEY).then((raw) => {
      const device = parseDrafts(raw);
      const deviceAt = this.storage.readItemUpdatedAt?.(DRAFTS_KEY) ?? 0;
      const mirrorWins = this.mirrorAt > deviceAt || (raw === null && Object.keys(this.drafts).length > 0);
      const stored: Record<string, ComposerDraft> = mirrorWins ? { ...device, ...this.drafts } : { ...device };
      for (const [key, at] of this.deleted) {
        const existing = stored[key];
        if (existing && at >= existing.updatedAt && at > deviceAt) delete stored[key];
      }
      for (const key of this.touched) {
        const draft = this.drafts[key];
        if (draft) stored[key] = draft;
        else delete stored[key];
      }
      this.drafts = stored;
      this.loaded = true;
      for (const listener of this.listeners) listener();
      if (this.touched.size || JSON.stringify(stored) !== raw) this.schedulePersist();
    }).finally(() => { this.loading = null; });
    return this.loading;
  }

  get(key: string): ComposerDraft | null { return this.drafts[key] ?? null; }

  readItemSync(key: string): string | null { return this.storage.readItemSync(key); }

  readItem(key: string): Promise<string | null> { return this.storage.readItem(key); }

  writeItemSync(key: string, value: string): void { this.storage.writeItemSync?.(key, value); }

  writeItem(key: string, value: string): Promise<void> { return this.storage.writeItem(key, value); }

  set(key: string, draft: { text: string; attachments: ComposerAttachment[]; quote?: QuotedMessage | null } | null): void {
    // Deleting a not-yet-loaded draft must leave a tombstone for hydration.
    this.touched.add(key);
    const now = Date.now();
    if (isDraftEmpty(draft)) {
      delete this.drafts[key];
      this.deleted.set(key, now);
    } else {
      this.drafts[key] = { text: draft!.text, attachments: draft!.attachments, ...(draft!.quote ? { quote: draft!.quote } : {}), updatedAt: now };
      this.deleted.delete(key);
    }
    if (this.deleted.size > MAX_TOMBSTONES) {
      this.deleted = new Map([...this.deleted.entries()].sort((a, b) => a[1] - b[1]).slice(-MAX_TOMBSTONES));
    }
    this.schedulePersist();
  }

  private mirrorJson(draftsJson: string): string {
    return `{"version":2,"updatedAt":${this.mirrorAt},"drafts":${draftsJson},"deleted":${JSON.stringify(Object.fromEntries(this.deleted))}}`;
  }

  private schedulePersist(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = null; void this.flush().catch(() => {}); }, 200);
  }

  async flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = this.flushOnce().finally(() => { this.flushing = null; });
    return this.flushing;
  }

  private async flushOnce(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    try {
      await this.load();
      const json = JSON.stringify(this.drafts);
      if (!draftsJsonWithinLimits(json, Object.keys(this.drafts).length)) {
        throw new Error("This draft is too large to save. Its full text is still here; shorten it or send it before leaving.");
      }
      this.mirrorAt = Date.now();
      this.storage.writeItemSync?.(DRAFTS_KEY, this.mirrorJson(json));
      await this.storage.writeItem(DRAFTS_KEY, json);
    } catch (error) {
      this.storage.reportError?.(error);
      throw error;
    }
  }
}
