import type { PluginHookEvents } from "@getpaseo/plugin/server";
import { redactSecrets } from "../shared/activity";
import { BOT_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL, type GroupChat, type GroupChatThread } from "../shared/bot";
import { groupPrompt, groupSystemPrompt } from "../shared/group-chat";
import { TASK_RUN_CARD, type GroupTask, type GroupTaskRun } from "../shared/group-tasks";
import { findRoomThreadAgents, startChat } from "./chats";
import { changeGroupTaskRun, listGroupTasks, updateGroupTask } from "./group-tasks";
import type { BotsHost } from "./host";
import type { PaseoApi } from "./paseo";
import type { Relay } from "./relay";

const ACTIVE: GroupTaskRun["state"][] = ["queued", "starting", "running", "permission"];
const SYNC_CONCURRENCY = 4;
const ANSWER_PAGE_SIZE = 40;
const ANSWER_LOOKUP_PAGES = 6;

type TimelineEntryLike = {
  turnId?: string | null;
  item?: { type?: string; text?: unknown };
};

/** Persistent dispatch and source-topic updates for room tasks. */
export class TaskDispatcher {
  private readonly start: typeof startChat;
  private readonly detach: () => void;
  private timer: ReturnType<typeof setInterval> | null = null;
  private active: Promise<void> | null = null;
  private pending = false;
  private readonly runQueues = new Map<string, Promise<unknown>>();
  private stopped = false;

  constructor(private readonly host: BotsHost, private readonly relay: Relay, options: { start?: typeof startChat; autoStart?: boolean } = {}) {
    this.start = options.start ?? startChat;
    this.detach = options.autoStart === false ? () => {} : host.onAttach(() => {
      if (this.timer || this.stopped) return;
      this.timer = setInterval(() => this.kick(), 5000);
      this.timer.unref?.();
      this.kick();
    });
  }

  kick(): void {
    if (this.stopped) return;
    if (this.active) {
      this.pending = true;
      return;
    }
    void this.startSync().catch((error: unknown) => console.warn("paseo-bot-chat: task dispatch could not be synchronized", error));
  }

  sync(): Promise<void> {
    if (this.stopped || !this.host.paseo) return Promise.resolve();
    if (this.active) {
      // A request during an active scan asks for one more pass afterwards.
      this.pending = true;
      return this.active;
    }
    return this.startSync();
  }

  private startSync(): Promise<void> {
    if (this.stopped || !this.host.paseo) return Promise.resolve();
    const work = this.synchronize()
      .catch((error: unknown) => console.warn("paseo-bot-chat: task dispatch could not be synchronized", error))
      .finally(() => {
        if (this.active !== work) return;
        this.active = null;
        if (this.pending && !this.stopped) {
          this.pending = false;
          void this.startSync().catch(() => {});
        }
      });
    this.active = work;
    return work;
  }

  private async synchronize(): Promise<void> {
    // One snapshot per scan; every write below re-reads the ledger under its
    // serialized queue and only patches conditional fields, so a stale
    // snapshot can never overwrite a concurrent change.
    const tasks = await listGroupTasks();
    const queue: Array<{ task: GroupTask; run: GroupTaskRun }> = [];
    for (const task of tasks) {
      for (const run of task.runs) queue.push({ task, run });
    }
    const worker = async () => {
      while (!this.stopped) {
        const next = queue.shift();
        if (!next) return;
        await this.processRun(next.task, next.run);
      }
    };
    const count = Math.min(SYNC_CONCURRENCY, queue.length);
    await Promise.all(Array.from({ length: count }, () => worker()));
  }

  private async processRun(task: GroupTask, run: GroupTaskRun): Promise<void> {
    let latestTask = task;
    const adopt = (next: GroupTask | null | undefined) => { if (next) latestTask = next; };
    try {
      if (this.stopped) return;
      if (run.state === "queued" || run.state === "starting") {
        await this.launch(task, run, adopt);
      } else if (run.state === "running" || run.state === "permission") {
        await this.refresh(task, run, adopt);
      } else if (run.state === "finished" && !run.result && run.resultTurnId) {
        const result = await this.answerForTurn(run.agentId, run.resultTurnId);
        if (result) adopt(await changeGroupTaskRun(task.id, run.id, (current) => {
          if (current.hidden || current.state !== "finished" || current.result || current.resultTurnId !== run.resultTurnId) return null;
          return { result, deliveryError: null };
        }));
      }
      const latestRun = latestTask.runs.find((entry) => entry.id === run.id);
      if (latestRun && !latestRun.hidden && latestRun.noticeVersion > latestRun.deliveredVersion) {
        await this.publish(task.id, run.id, latestTask);
      }
    } catch (error) {
      console.warn("paseo-bot-chat: task update will be retried", error);
    }
  }

  private async transition(taskId: string, runId: string, from: readonly GroupTaskRun["state"][], patch: Partial<GroupTaskRun>): Promise<GroupTask | null> {
    return changeGroupTaskRun(taskId, runId, (run) => {
      if (!from.includes(run.state)) return null;
      const unchanged = Object.entries(patch).every(([key, value]) => (run as unknown as Record<string, unknown>)[key] === value);
      return unchanged ? null : patch;
    });
  }

  private async launch(task: GroupTask, run: GroupTaskRun, adopt: (next: GroupTask | null) => void): Promise<void> {
    const paseo = this.host.requirePaseo();
    const values = await this.host.values();
    if (!values) return;
    const room = values.groupChats?.find((entry) => entry.id === task.roomId);
    if (!room) {
      adopt(await this.transition(task.id, run.id, ["queued", "starting"], { state: "failed", error: "The room no longer exists." }));
      return;
    }
    const bot = values.bots.find((entry) => entry.id === run.assigneeBotId && !entry.archived && !entry.hostId);
    if (!bot || !room.members.some((member) => member.botId === bot.id)) {
      adopt(await this.transition(task.id, run.id, ["queued", "starting"], { state: "failed", error: "The task assignee is unavailable." }));
      return;
    }
    if (run.state === "starting") {
      // A previous attempt may already have created the reserved chat. A
      // network error keeps it "starting" so the next scan retries; only a
      // successful "not found" response proves the chat does not exist.
      const existing = await paseo.agents.ref(run.agentId).refresh();
      if (existing) {
        const labels = existing.agent.labels;
        if (labels?.[BOT_LABEL] !== run.assigneeBotId || labels[GROUP_CHAT_LABEL] !== task.roomId || labels[GROUP_THREAD_LABEL] !== run.threadId) {
          adopt(await this.transition(task.id, run.id, ["queued", "starting"], { state: "failed", error: "The reserved task chat belongs to another conversation." }));
          return;
        }
        adopt(await this.transition(task.id, run.id, ["queued", "starting"], { state: "running", error: null }));
        return;
      }
    }
    const marked = await changeGroupTaskRun(task.id, run.id, (entry, owner) => {
      if (entry.state !== "queued" && entry.state !== "starting") return null;
      if (owner.assigneeBotId !== entry.assigneeBotId) return { state: "canceled", error: "The assignee changed before this run started." };
      return entry.state === "queued" ? { state: "starting" } : null;
    });
    adopt(marked);
    if (marked?.runs.find((entry) => entry.id === run.id)?.state !== "starting") return;
    const prompt = groupPrompt({
      chat: room, self: bot, bots: values.bots, history: [],
      task: { title: task.title, brief: task.brief },
      text: "请开始处理当前任务，完成后汇报结果。需要用户处理时说明原因。任务编号是 " + task.id + "。",
    });
    try {
      await this.start(this.host, this.relay, bot, {
        agentId: run.agentId, prompt, title: (room.name + " · " + task.title).slice(0, 200),
        labels: { [GROUP_CHAT_LABEL]: room.id, [GROUP_THREAD_LABEL]: run.threadId },
        systemPromptSuffix: groupSystemPrompt(room, bot, values.bots),
      });
      adopt(await this.transition(task.id, run.id, ["queued", "starting"], { state: "running", error: null }));
    } catch (error) {
      // A lost create response may still have created the agent under its
      // reserved id. A failed refresh is transient, so keep retrying instead
      // of marking the task failed on a network error.
      const snapshot = await paseo.agents.ref(run.agentId).refresh().catch(() => undefined);
      if (snapshot === undefined) throw error;
      if (snapshot) adopt(await this.transition(task.id, run.id, ["queued", "starting"], { state: "running", error: null }));
      else adopt(await this.transition(task.id, run.id, ["queued", "starting"], { state: "failed", error: redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 1000) }));
    }
  }

  private async refresh(task: GroupTask, run: GroupTaskRun, adopt: (next: GroupTask | null) => void): Promise<void> {
    const snapshot = await this.host.requirePaseo().agents.ref(run.agentId).refresh();
    if (!snapshot) {
      adopt(await this.transition(task.id, run.id, ["running", "permission"], { state: "failed", error: "The task chat is no longer available." }));
      return;
    }
    const agent = snapshot.agent;
    if (agent.archivedAt) {
      adopt(await this.transition(task.id, run.id, ["running", "permission"], { state: "failed", error: "The task chat was archived." }));
    } else if (agent.pendingPermissions?.length) {
      if (run.state !== "permission") adopt(await this.transition(task.id, run.id, ["running"], { state: "permission" }));
    } else if (agent.status === "running" || agent.status === "initializing" || !!agent.activeTurn) {
      if (run.state !== "running") adopt(await this.transition(task.id, run.id, ["permission"], { state: "running" }));
    } else if (agent.status === "error") {
      adopt(await this.transition(task.id, run.id, ["running", "permission"], { state: "failed", error: redactSecrets(agent.lastError || "The task stopped with an error.").slice(0, 1000) }));
    } else if (agent.status === "idle") {
      const latest = await this.latestAnswer(run.agentId);
      adopt(await this.transition(task.id, run.id, ["running", "permission"], {
        state: "finished", inferredFinish: true, result: latest.result, resultTurnId: latest.turnId, error: null,
      }));
    }
  }

  private async latestAnswer(agentId: string): Promise<{ result: string | null; turnId: string | null }> {
    const page = await this.host.requirePaseo().agents.ref(agentId).timeline
      .refetch({ direction: "tail", projection: "projected", limit: 1, wholeTurns: true });
    if (page.error) throw new Error(page.error);
    const entries = (page.entries ?? []) as unknown as TimelineEntryLike[];
    const newest = [...entries].reverse();
    const turnId = newest.find((entry) => entry.turnId)?.turnId ?? null;
    const reply = newest.find((entry) => (entry.turnId ?? null) === turnId &&
      entry.item?.type === "assistant_message" && typeof entry.item.text === "string" && entry.item.text.trim());
    return { result: reply ? String(reply.item?.text ?? "").trim().slice(0, 4000) : null, turnId: turnId ?? null };
  }

  private async answerForTurn(agentId: string, turnId: string): Promise<string | null> {
    const handle = this.host.requirePaseo().agents.ref(agentId);
    let page = await handle.timeline.refetch({
      direction: "tail", projection: "projected", limit: ANSWER_PAGE_SIZE, wholeTurns: true,
    });
    if (page.error) throw new Error(page.error);
    for (let pages = 0; pages < ANSWER_LOOKUP_PAGES; pages++) {
      const entries = (page.entries ?? []) as unknown as TimelineEntryLike[];
      const matching = entries.filter((entry) => entry.turnId === turnId);
      if (matching.length > 0) {
        const reply = [...matching].reverse().find((entry) => entry.item?.type === "assistant_message" && typeof entry.item.text === "string" && entry.item.text.trim());
        return reply ? String(reply.item?.text ?? "").trim().slice(0, 4000) : null;
      }
      if (!(page.hasOlder && page.startCursor)) return null;
      const before = page.startCursor;
      page = await handle.timeline.refetch({
        direction: "before", cursor: before, projection: "projected", limit: ANSWER_PAGE_SIZE, wholeTurns: true,
      });
      if (page.error) throw new Error(page.error);
      if (!page.entries?.length) return null;
      if (page.startCursor && page.startCursor.seq >= before.seq) return null;
    }
    return null;
  }

  async finished(event: Pick<PluginHookEvents["agent.turn.after"], "agent" | "turnId" | "outcome"> | { agent: { id: string }; turnId: string | null; outcome: PluginHookEvents["agent.turn.after"]["outcome"] }): Promise<void> {
    const task = (await listGroupTasks()).find((entry) => entry.runs.some((run) => run.agentId === event.agent.id));
    const run = task?.runs.find((entry) => entry.agentId === event.agent.id);
    if (!task || !run) return;
    const { outcome, turnId } = event;
    const result = outcome.kind === "completed" && turnId && !run.result
      ? await this.answerForTurn(run.agentId, turnId).catch(() => null)
      : null;
    // Recheck under the ledger lock. Polling can finish between lookup and commit.
    await changeGroupTaskRun(task.id, run.id, (current) => {
      if (current.hidden) return null;
      if (!ACTIVE.includes(current.state)) {
        if (current.state !== "finished" || !turnId) return null;
        if (current.resultTurnId && current.resultTurnId !== turnId) return null;
        // Polling may have observed idle before the first tagged row arrived.
        // Only the first definitive callback can correct an inferred finish.
        if (!current.inferredFinish) {
          if (outcome.kind !== "completed" || current.result) return null;
          if (!result && current.resultTurnId === turnId) return null;
        }
      }
      if (outcome.kind === "completed") {
        return {
          state: "finished", inferredFinish: false, resultTurnId: turnId,
          result: result ?? current.result, error: null,
        };
      }
      return {
        state: outcome.kind === "failed" ? "failed" : "canceled",
        inferredFinish: false, result: null, resultTurnId: null,
        error: outcome.kind === "failed" ? redactSecrets(outcome.error.message).slice(0, 1000) : null,
      };
    });
    await this.publish(task.id, run.id).catch((error: unknown) => console.warn("paseo-bot-chat: task result will be retried", error));
  }

  private publish(taskId: string, runId: string, snapshot?: GroupTask): Promise<void> {
    return this.enqueueRun(runId, () => this.publishLatest(taskId, runId, snapshot));
  }

  private enqueueRun<T>(runId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.runQueues.get(runId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(work);
    const settled = next.then(() => {}, () => {});
    this.runQueues.set(runId, settled);
    void settled.finally(() => { if (this.runQueues.get(runId) === settled) this.runQueues.delete(runId); });
    return next;
  }

  /**
   * Hides a deleted task topic in the ledger, serialized behind any publish
   * already in flight for the runs of that topic. The SDK provides no atomic
   * timeline-append vs ledger update, so this in-process ordering is the
   * conservative guarantee: a publish that already started may land once, and
   * every later scan sees the run as hidden and publishes nothing. Callers show
   * a clear "topic unavailable" state when an old card points at the deleted
   * topic instead of silently jumping to another topic.
   */
  async hideThread(taskId: string, threadId: string): Promise<GroupTask> {
    const task = (await listGroupTasks()).find((entry) => entry.id === taskId);
    const runIds = task?.runs.filter((run) => run.threadId === threadId).map((run) => run.id) ?? [];
    if (runIds.length === 0) return updateGroupTask({ id: taskId, hideThreadId: threadId, by: "user" });
    let updated: GroupTask | null = null;
    for (const runId of runIds) {
      await this.enqueueRun(runId, async () => {
        if (!updated) updated = await updateGroupTask({ id: taskId, hideThreadId: threadId, by: "user" });
      });
    }
    return updated!;
  }

  private async setDeliveryError(taskId: string, runId: string, error: string, expectVersion?: number): Promise<void> {
    await changeGroupTaskRun(taskId, runId, (run) => {
      if (run.hidden) return null;
      if (expectVersion !== undefined && run.noticeVersion !== expectVersion) return null;
      if ((run.deliveryError ?? null) === error) return null;
      return { deliveryError: error };
    });
  }

  private async resolveSourceAgent(
    paseo: PaseoApi,
    room: GroupChat,
    source: GroupChatThread,
    recordedAgentId: string | null,
  ): Promise<{ agentId: string } | { error: string }> {
    const mismatch = (agent: { labels?: Record<string, string>; archivedAt?: string | null }): string | null => {
      const labels = agent.labels ?? {};
      const botId = labels[BOT_LABEL];
      if (!botId || !source.members.some((member) => member.botId === botId)) return "The source chat no longer matches this room topic.";
      if (labels[GROUP_CHAT_LABEL] !== room.id) return "The source chat no longer matches this room topic.";
      if (labels[GROUP_THREAD_LABEL] && labels[GROUP_THREAD_LABEL] !== source.id) return "The source chat no longer matches this room topic.";
      return null;
    };
    if (recordedAgentId) {
      // Network failures throw and retry later; a successful miss or archive is final for now.
      const snapshot = await paseo.agents.ref(recordedAgentId).refresh();
      if (!snapshot) return { error: "The source chat is no longer available." };
      if (snapshot.agent.archivedAt) return { error: "The source chat was archived." };
      const problem = mismatch(snapshot.agent);
      return problem ? { error: problem } : { agentId: recordedAgentId };
    }
    for (const candidate of source.members) {
      let agentId = candidate.agentId;
      if (!agentId) {
        const discovered = await findRoomThreadAgents(this.host, room.id, candidate.botId, [source.id]);
        agentId = discovered.get(source.id) ?? null;
      }
      if (!agentId) continue;
      const snapshot = await paseo.agents.ref(agentId).refresh().catch(() => null);
      if (!snapshot || snapshot.agent.archivedAt) continue;
      if (snapshot.agent.labels?.[BOT_LABEL] !== candidate.botId) continue;
      if (mismatch(snapshot.agent)) continue;
      return { agentId };
    }
    return { error: "No source chat is available for this update." };
  }

  private async publishLatest(taskId: string, runId: string, snapshot?: GroupTask): Promise<void> {
    const paseo = this.host.requirePaseo();
    const task = snapshot?.id === taskId ? snapshot : (await listGroupTasks()).find((entry) => entry.id === taskId);
    const run = task?.runs.find((entry) => entry.id === runId);
    if (!task || !run || run.hidden || run.noticeVersion <= run.deliveredVersion || !run.sourceThreadId) return;
    const values = await this.host.values();
    const room = values?.groupChats?.find((entry) => entry.id === task.roomId);
    if (!values) return; // settings unavailable is transient; try again later
    if (!room) {
      await this.setDeliveryError(taskId, runId, "The room is no longer available.", run.noticeVersion);
      return;
    }
    const source = room.threads.find((entry) => entry.id === run.sourceThreadId);
    if (!source) {
      await this.setDeliveryError(taskId, runId, "The source topic is no longer available.", run.noticeVersion);
      return;
    }
    const resolved = await this.resolveSourceAgent(paseo, room, source, run.sourceAgentId);
    if ("error" in resolved) {
      await this.setDeliveryError(taskId, runId, resolved.error, run.noticeVersion);
      return;
    }
    // Re-read before appending: the run may have been hidden or changed while
    // the source chat was being checked.
    const fresh = await listGroupTasks();
    const freshTask = fresh.find((entry) => entry.id === taskId);
    const freshRun = freshTask?.runs.find((entry) => entry.id === runId);
    if (!freshTask || !freshRun || freshRun.hidden || freshRun.deliveredVersion >= freshRun.noticeVersion) return;
    const version = freshRun.noticeVersion;
    if (version !== run.noticeVersion) return; // a newer notice is published by the next scan
    try {
      await paseo.agents.ref(resolved.agentId).timeline.append({
        type: "plugin", id: "task-run:" + runId, ...TASK_RUN_CARD,
        data: {
          taskId, title: freshTask.title, roomId: room.id, threadId: freshRun.threadId,
          botId: freshRun.assigneeBotId, agentId: freshRun.agentId, state: freshRun.state, taskStatus: freshTask.status,
          result: freshRun.result, error: freshRun.error, note: freshTask.notes.at(-1)?.text ?? null,
        },
      });
    } catch (error) {
      await this.setDeliveryError(taskId, runId, redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 1000), version);
      return;
    }
    await changeGroupTaskRun(taskId, runId, (current) => current.noticeVersion === version && current.deliveredVersion < version ? { deliveredVersion: version, deliveryError: null } : null);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.pending = false;
    this.detach();
    if (this.timer) clearInterval(this.timer);
    await this.active?.catch(() => {});
    await Promise.allSettled(this.runQueues.values());
  }
}
