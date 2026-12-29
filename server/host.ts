import type { PaseoApi } from "./paseo";
import type { PluginSettings } from "@getpaseo/plugin/server";
import { BOT_LABEL, EMPTY_LIBRARY, type Bot, type BotSettingsValues, type botSettings, type Library } from "../shared/bot";
import type { MemoryJournal } from "./journal";
import { ROUTINE_LABEL } from "../shared/chat";
import type { RoutineService } from "./routine-service";
import type { ExternalButton } from "../shared/channels";
import { withTaskThreads } from "../shared/group-tasks";
import { listGroupTasks } from "./group-tasks";

// What every server feature needs: the saved settings (read-only on the
// server), and the plugin's Paseo API. The SDK only hands the API out inside
// RPC handlers and lifecycle hooks. A server-owned SDK connection supplies the
// initial API when no app is open; the plugin session takes over on first use.

type Listener = (paseo: PaseoApi) => void;

export interface ExternalChannelNotifier {
  notifyAgent(agentId: string, text: string, buttons?: readonly ExternalButton[]): Promise<{ sent: number; skipped: number; errors: string[] }>;
  /** After a Paseo card is answered, send its final reply to the external subscribers without changing their selected topic. */
  notifyCardResult(agentId: string, messageId: string): Promise<void>;
  followRelay?(source: string, prompts: string[], agentId: string, messageId: string, memberName: string): Promise<void>;
}

export class BotsHost {
  private api: PaseoApi | null = null;
  private readonly listeners = new Set<Listener>();
  private borrowed = false;
  bootstrapError: string | null = null;
  private routineService: RoutineService | null = null;
  private memoryJournal: MemoryJournal | null = null;
  private channels: ExternalChannelNotifier | null = null;
  private taskDispatcher: { kick(): void } | null = null;
  private readonly pendingRoomAgents = new Map<string, { botId: string; roomId: string; threadId: string }>();
  private localServerIdValue: string | null = null;

  constructor(readonly settings: PluginSettings<typeof botSettings.schema>) {}

  attachRoutines(service: RoutineService): () => void {
    this.routineService = service;
    return () => { if (this.routineService === service) this.routineService = null; };
  }

  attachMemoryJournal(journal: MemoryJournal): () => void {
    this.memoryJournal = journal;
    return () => { if (this.memoryJournal === journal) this.memoryJournal = null; };
  }

  attachChannels(channels: ExternalChannelNotifier): () => void {
    this.channels = channels;
    return () => { if (this.channels === channels) this.channels = null; };
  }

  attachTaskDispatcher(dispatcher: { kick(): void }): () => void {
    this.taskDispatcher = dispatcher;
    return () => { if (this.taskDispatcher === dispatcher) this.taskDispatcher = null; };
  }

  requireTaskDispatcher(): { kick(): void } {
    if (!this.taskDispatcher) throw new Error("The room task dispatcher is not available.");
    return this.taskDispatcher;
  }

  requireMemoryJournal(): MemoryJournal {
    if (!this.memoryJournal) throw new Error("The memory journal is not available. Reopen Bot Chat and try again.");
    return this.memoryJournal;
  }

  requireRoutines(): RoutineService {
    if (!this.routineService) throw new Error("The routine scheduler is not available. Reopen the Bots plugin and try again.");
    return this.routineService;
  }

  requireChannels(): ExternalChannelNotifier {
    if (!this.channels) throw new Error("External chat is not available. Reopen Bot Chat and try again.");
    return this.channels;
  }

  get hasChannels(): boolean {
    return this.channels !== null;
  }

  attach(paseo: PaseoApi, fallback = false): void {
    if (fallback && this.borrowed) return;
    this.borrowed ||= !fallback;
    this.bootstrapError = null;
    if (this.api === paseo) return;
    this.api = paseo;
    for (const listener of this.listeners) listener(paseo);
  }

  onAttach(listener: Listener): () => void {
    this.listeners.add(listener);
    if (this.api) listener(this.api);
    return () => { this.listeners.delete(listener); };
  }

  get hasPluginApi(): boolean { return this.borrowed; }

  get paseo(): PaseoApi | null {
    return this.api;
  }

  /** The Paseo API, or an error a tool can show the agent. */
  requirePaseo(): PaseoApi {
    if (!this.api) throw new Error(this.bootstrapError ?? "Paseo is still connecting. Try again shortly.");
    return this.api;
  }

  private async savedSettings(): Promise<BotSettingsValues | null> {
    const state = await this.settings.read();
    return state.status === "ready" ? state.values : null;
  }

  async values(): Promise<BotSettingsValues | null> {
    const values = await this.savedSettings();
    if (!values?.groupChats?.length) return values;
    const tasks = await listGroupTasks().catch(() => null);
    if (!tasks?.some((task) => task.runs.length)) return values;
    return { ...values, groupChats: withTaskThreads(values.groupChats, tasks) };
  }

  /** This daemon's stable server id; a bot with this hostId still runs locally. */
  async localServerId(): Promise<string | null> {
    if (this.localServerIdValue) return this.localServerIdValue;
    try {
      const directory = await this.paseo?.hosts?.list();
      const id = directory?.self?.serverId ?? null;
      if (id) this.localServerIdValue = id;
      return id;
    } catch {
      return null;
    }
  }

  async library(): Promise<Library> {
    return (await this.savedSettings())?.library ?? EMPTY_LIBRARY;
  }

  async bots(): Promise<Bot[]> {
    return (await this.savedSettings())?.bots ?? [];
  }

  async bot(botId: string): Promise<Bot | null> {
    return (await this.bots()).find((bot) => bot.id === botId) ?? null;
  }

  async reserveRoomAgent(agentId: string, botId: string, roomId: string, threadId: string): Promise<void> {
    const values = await this.values();
    const room = values?.groupChats?.find((entry) => entry.id === roomId);
    const member = room?.threads.find((entry) => entry.id === threadId)?.members.find((entry) => entry.botId === botId);
    const bot = values?.bots.find((entry) => entry.id === botId && !entry.archived);
    if (!bot || !room?.members.some((entry) => entry.botId === botId) || !member || (member.agentId && member.agentId !== agentId)) {
      throw new Error("This bot is not available in that room topic.");
    }
    const existing = this.pendingRoomAgents.get(agentId);
    if (existing && (existing.botId !== botId || existing.roomId !== roomId || existing.threadId !== threadId)) {
      throw new Error("This chat is already assigned to another room topic.");
    }
    if (this.pendingRoomAgents.size >= 1000) this.pendingRoomAgents.delete(this.pendingRoomAgents.keys().next().value!);
    this.pendingRoomAgents.set(agentId, { botId, roomId, threadId });
  }

  roomAgentReservation(agentId: string) {
    return this.pendingRoomAgents.get(agentId) ?? null;
  }

  private readonly chatBots = new Map<string, string | null>();

  /** A bot chat's bot, its current title (Paseo names chats after their first message), routine and labels; null for other agents. */
  async chatOf(agentId: string): Promise<{ botId: string; title: string | null; routineId: string | null; labels: Record<string, string>; metadata?: Record<string, unknown> } | null> {
    if (this.chatBots.get(agentId) === null) return null;
    const snapshot = await this.paseo?.agents.ref(agentId).refresh().catch(() => null);
    if (!snapshot) return null;
    const botId = snapshot.agent.labels?.[BOT_LABEL] ?? null;
    if (this.chatBots.size > 500) this.chatBots.clear();
    this.chatBots.set(agentId, botId);
    const labels = snapshot.agent.labels ?? {};
    return botId ? { botId, title: snapshot.agent.title ?? null, routineId: labels[ROUTINE_LABEL] ?? null, labels, metadata: snapshot.agent.metadata ?? {} } : null;
  }

  /** The bot a chat belongs to, from the label it was created with; null for other agents. */
  async botIdOf(agentId: string): Promise<string | null> {
    const known = this.chatBots.get(agentId);
    return known !== undefined ? known : ((await this.chatOf(agentId))?.botId ?? null);
  }
}
