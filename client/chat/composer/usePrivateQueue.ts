import { useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import type { BotHost } from "../../data";
import { t } from "../../i18n";
import { errorText } from "../../native";
import type { PaseoAgent } from "../../paseo";
import { stopAgent } from "../../stop-agent";
import { queueErrorMessage } from "../queue-error";
import { useQueueDrain } from "../useQueueDrain";
import { prioritizeQueuedMessage, readQueuedMessages, removeQueuedMessage, setQueuedMessagesPaused, updateQueuedMessage, useQueue } from "./drafts";
import { agentHasActiveWork, canDrainAgentQueue, shouldDrainQueue, type QueuedMessage } from "./logic";

interface PrivateQueueInput {
  draftKey: string;
  host: BotHost;
  agentId: string | null;
  agent?: PaseoAgent | null;
  running: boolean;
  snapshotKnown: boolean;
  processing: boolean;
  directAwaiting: boolean;
  deliver(message: Omit<QueuedMessage, "id">): Promise<void>;
  focusInput(): void;
  setSendError(error: string | null): void;
  setDirectAwaiting(value: boolean): void;
}

export function usePrivateQueue({
  draftKey, host, agentId, agent, running, snapshotKnown, processing, directAwaiting,
  deliver, focusInput, setSendError, setDirectAwaiting,
}: PrivateQueueInput) {
  const toast = useToast();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [stopping, setStopping] = useState(false);
  const stopLock = useRef(false);
  const [sendingQueueId, setSendingQueueId] = useState<string | null>(null);
  const [queueBlocked, setQueueBlocked] = useState(false);
  const [stopDialog, setStopDialog] = useState<{ turnId: string | null; permissionIds: string[] } | null>(null);
  const [priorityDialog, setPriorityDialog] = useState<{ itemId: string; kind: "steer" | "send-now" } | null>(null);
  const [queueReady, setQueueReady] = useState(false);
  const queue = useQueue(draftKey, (reason) => toast.error(queueErrorMessage(reason)), () => setQueueReady(true));
  const permissions = agent?.pendingPermissions ?? [];
  // Pause belongs to the queued items themselves, so an emptied or remotely resumed
  // queue never leaves a hidden local pause blocking new input.
  const queuePaused = queue.some((entry) => entry.paused);
  const hasSnapshot = agent !== undefined;
  const knownSnapshot = snapshotKnown && (!hasSnapshot || agent !== null);
  const agentBusy = agentHasActiveWork(agent, running);
  const knownIdle = agentId !== null && canDrainAgentQueue(agent, { running, known: knownSnapshot });
  const canStop = knownSnapshot && agentBusy && agentId !== null && !!host.api;
  const dialogOpen = !!stopDialog || !!priorityDialog;
  const resumeQueue = () => {
    if (queue.some((entry) => entry.paused)) setQueuedMessagesPaused(draftKey, false);
    setQueueBlocked(false);
    setSendError(null);
  };

  // After a direct send, give the agent a moment to report running before draining.
  useEffect(() => {
    if (!directAwaiting) return;
    if (agentBusy || !knownSnapshot) setDirectAwaiting(false);
  }, [directAwaiting, agentBusy, knownSnapshot]);
  useEffect(() => {
    if (!directAwaiting) return;
    const timer = setTimeout(() => setDirectAwaiting(false), 4000);
    return () => clearTimeout(timer);
  }, [directAwaiting]);

  useQueueDrain({
    queue,
    canDrain: shouldDrainQueue({
      busy: !queueReady || !knownIdle || queuePaused || queueBlocked || dialogOpen || processing || directAwaiting,
      queued: queue.length,
      inFlight: false,
      hasAgent: !!host.api && agentId !== null,
    }),
    readQueue: () => readQueuedMessages(draftKey),
    send: async (next) => {
      const messageId = next.messageId ?? next.id;
      if (!next.messageId) updateQueuedMessage(draftKey, { ...next, messageId });
      setSendingQueueId(next.id);
      try {
        await deliver({ text: next.text, attachments: next.attachments, messageId });
        const live = readQueuedMessages(draftKey).find((item) => item.id === next.id);
        return live?.messageId === messageId ? "sent" : "waiting";
      } catch (error) {
        if (mounted.current) {
          setSendError(error instanceof Error && error.message ? error.message : t("Failed to send message"));
          setQueueBlocked(true);
        }
        return "failed";
      } finally {
        if (mounted.current) setSendingQueueId((current) => (current === next.id ? null : current));
      }
    },
    remove: (id) => removeQueuedMessage(draftKey, id),
    awaitRunning: true,
    running: agentBusy,
    awaitTimeoutMs: 4000,
  });

  const requestSteer = (item: QueuedMessage) => {
    if (!queue.some((entry) => entry.id === item.id)) return;
    if (sendingQueueId === item.id) return;
    setPriorityDialog({ itemId: item.id, kind: "steer" });
  };

  const requestSendNow = (item: QueuedMessage) => {
    if (!queue.some((entry) => entry.id === item.id)) return;
    if (sendingQueueId === item.id) return;
    if (knownIdle) {
      prioritizeQueuedMessage(draftKey, item.id);
      resumeQueue();
      return;
    }
    setPriorityDialog({ itemId: item.id, kind: "send-now" });
  };

  const confirmPriority = () => {
    const dialog = priorityDialog;
    setPriorityDialog(null);
    if (!dialog) return;
    prioritizeQueuedMessage(draftKey, dialog.itemId);
    if (dialog.kind === "send-now") resumeQueue();
  };

  // ------------------------------------------------------------ stop

  const requestStop = () => {
    if (!canStop || !agentId || !host.api || stopLock.current || dialogOpen) return;
    setStopDialog({ turnId: agent?.activeTurn?.turnId ?? null, permissionIds: permissions.map((permission) => permission.id) });
  };

  // The public reload API interrupts active work while preserving this chat's history.
  const confirmStop = async () => {
    const dialog = stopDialog;
    setStopDialog(null);
    if (!dialog || !agentId || !host.api || stopLock.current) return;
    stopLock.current = true;
    setStopping(true);
    const queuedNow = readQueuedMessages(draftKey);
    const wasPaused = queuedNow.some((entry) => entry.paused);
    const pauseAdded = queuedNow.length > 0 && !wasPaused;
    if (queuedNow.length > 0) setQueuedMessagesPaused(draftKey, true);
    try {
      const result = await stopAgent(host.api, agentId, dialog);
      if (result.stopped) toast.show(t("Stopped. Queued messages stay paused until you resume them."), { variant: "success" });
      else {
        // The confirmed stop did not run; don't leave an ordinary queue paused.
        if (pauseAdded) setQueuedMessagesPaused(draftKey, false);
        toast.show(t(result.reason === "changed" ? "That turn already ended or changed, so nothing was stopped." : "There was no active turn to stop."));
      }
    } catch (error) {
      if (pauseAdded) setQueuedMessagesPaused(draftKey, false);
      toast.error(errorText(error));
    } finally {
      stopLock.current = false;
      if (mounted.current) setStopping(false);
    }
    focusInput();
  };

  return {
    queue, queuePaused, queueBlocked, knownIdle, canStop, dialogOpen, sendingQueueId,
    stopDialog, stopping, requestStop, confirmStop, cancelStop: () => setStopDialog(null),
    priorityDialog, requestSteer, requestSendNow, confirmPriority, cancelPriority: () => setPriorityDialog(null),
    resumeQueue,
    canSendDirect: queueReady && knownIdle && !queue.length && !queueBlocked && !directAwaiting && !processing,
  };
}
