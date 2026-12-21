import type { PaseoApi } from "./paseo";

export interface StopAgentExpectation {
  /** The active turn shown when the user opened the confirmation, when one was available. */
  turnId?: string | null;
  /** Pending permission requests shown when the user opened the confirmation. */
  permissionIds?: readonly string[];
}

export type StopAgentResult = { stopped: true } | { stopped: false; reason: "changed" | "idle" };

/**
 * Public 0.16 stop paths: deny an outstanding permission, otherwise interrupt by
 * reopening the session. A confirmation captured for an earlier turn must never
 * stop a later turn, so the target and any available turn id are checked again.
 */
export async function stopAgent(api: PaseoApi, agentId: string, expected: StopAgentExpectation = {}): Promise<StopAgentResult> {
  const agent = api.agents.ref(agentId);
  const snapshot = await agent.refresh();
  if (!snapshot) throw new Error("This chat is no longer available.");
  const hasExpected = expected.turnId !== undefined || expected.permissionIds !== undefined;
  const expectedTurnId = expected.turnId ?? null;
  const expectedPermissions = expected.permissionIds === undefined ? null : [...expected.permissionIds].sort();
  const sameSnapshot = (current: { status: string; activeTurn?: { turnId: string } | null; pendingPermissions?: readonly { id: string }[] }) => {
    if (!hasExpected) return true;
    const currentTurnId = current.activeTurn?.turnId ?? null;
    if (currentTurnId !== expectedTurnId) return false;
    if (expectedPermissions === null) return true;
    const currentPermissionIds = (current.pendingPermissions ?? []).map((entry) => entry.id);
    // A permission the confirmation never showed means the turn or request changed.
    return currentPermissionIds.every((id) => expectedPermissions.includes(id));
  };
  // A new turn or a different permission request owns the agent now; never stop it.
  if (!sameSnapshot(snapshot.agent)) return { stopped: false, reason: "changed" };
  const pending = snapshot.agent.pendingPermissions ?? [];
  const permission = expectedPermissions === null ? pending[0] : pending.find((entry) => expectedPermissions.includes(entry.id));
  if (permission) {
    try {
      await agent.respondToPermission({ requestId: permission.id, response: { behavior: "deny", interrupt: true, message: "Interrupted by the user." } });
      return { stopped: true };
    } catch (error) {
      // Another client may have answered while Stop was reading the snapshot.
      // Only fall back when that exact request is gone; connection errors stay visible.
      const latest = await agent.refresh().catch(() => null);
      if (!latest || latest.agent.pendingPermissions.some((entry) => entry.id === permission.id)) throw error;
      if (!sameSnapshot(latest.agent)) return { stopped: false, reason: "changed" };
      // Without a turn id there is no proof the running work is still the confirmed turn.
      if (hasExpected && expectedTurnId === null) return { stopped: false, reason: "changed" };
      if (latest.agent.status === "running" || latest.agent.status === "initializing") {
        await agent.reload();
        return { stopped: true };
      }
      return { stopped: false, reason: "idle" };
    }
  }
  // The confirmed permission is gone. Without a turn id we cannot verify this is the same turn.
  if (hasExpected && expectedPermissions !== null && expectedPermissions.length > 0 && expectedTurnId === null) return { stopped: false, reason: "changed" };
  if (snapshot.agent.status === "running" || snapshot.agent.status === "initializing") {
    // reload retains the chat's history and reruns session hooks; it does not send a new user message.
    await agent.reload();
    return { stopped: true };
  }
  return { stopped: false, reason: "idle" };
}
