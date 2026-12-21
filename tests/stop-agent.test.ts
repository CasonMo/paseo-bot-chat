import { describe, expect, it, vi } from "vitest";
import { stopAgent } from "../client/stop-agent";
import { shouldDrainQueue } from "../client/chat/composer/logic";
import { isQueuePaused, setQueuePaused, subscribeQueuePause } from "../client/chat/composer/queue-pause";

describe("stopping a bot through public Paseo APIs", () => {
  it("keeps Stop's queue pause when the composer unmounts and another surface opens it", () => {
    const changed = vi.fn();
    const unsubscribe = subscribeQueuePause(changed);
    setQueuePaused("agent:host:stopped-chat", true);
    expect(changed).toHaveBeenCalledTimes(1);
    unsubscribe();
    expect(isQueuePaused("agent:host:stopped-chat")).toBe(true);
    expect(isQueuePaused("agent:other-host:stopped-chat")).toBe(false);
    setQueuePaused("agent:host:stopped-chat", false);
    expect(isQueuePaused("agent:host:stopped-chat")).toBe(false);
    expect(changed).toHaveBeenCalledTimes(1);
  });
  it("keeps queued messages paused throughout a user stop until explicitly resumed", () => {
    expect(shouldDrainQueue({ busy: true, queued: 2, inFlight: false, hasAgent: true })).toBe(false);
    expect(shouldDrainQueue({ busy: false, queued: 2, inFlight: false, hasAgent: true })).toBe(true);
  });
  const setup = (status: string, permissions: { id: string }[] = []) => {
    const handle = { refresh: vi.fn().mockResolvedValue({ agent: { status, pendingPermissions: permissions } }), reload: vi.fn(), respondToPermission: vi.fn() };
    return { handle, api: { agents: { ref: () => handle } } as never };
  };
  it("denies a waiting permission with interruption", async () => {
    const { api, handle } = setup("running", [{ id: "permission" }]);
    await stopAgent(api, "agent");
    expect(handle.respondToPermission).toHaveBeenCalledWith({ requestId: "permission", response: { behavior: "deny", interrupt: true, message: "Interrupted by the user." } });
    expect(handle.reload).not.toHaveBeenCalled();
  });
  it("still interrupts if another client answers the permission before Stop can deny it", async () => {
    const { api, handle } = setup("running", [{ id: "permission" }]);
    handle.refresh.mockResolvedValueOnce({ agent: { status: "running", pendingPermissions: [{ id: "permission" }] } }).mockResolvedValueOnce({ agent: { status: "running", pendingPermissions: [] } });
    handle.respondToPermission.mockRejectedValue(new Error("Permission no longer pending"));
    await stopAgent(api, "agent");
    expect(handle.reload).toHaveBeenCalledTimes(1);
  });
  it("keeps permission failures visible when the same permission is still pending", async () => {
    const { api, handle } = setup("running", [{ id: "permission" }]);
    handle.respondToPermission.mockRejectedValue(new Error("Disconnected"));
    await expect(stopAgent(api, "agent")).rejects.toThrow("Disconnected");
    expect(handle.reload).not.toHaveBeenCalled();
  });
  it("interrupts a running turn by reopening its provider session", async () => {
    const { api, handle } = setup("running");
    await stopAgent(api, "agent");
    expect(handle.reload).toHaveBeenCalledTimes(1);
    expect(handle.respondToPermission).not.toHaveBeenCalled();
  });
  it("does not reload a turn that finished while the stop button was being pressed", async () => {
    const { api, handle } = setup("idle");
    await stopAgent(api, "agent");
    expect(handle.reload).not.toHaveBeenCalled();
  });
  it("reports a missing chat", async () => {
    const { api, handle } = setup("idle");
    handle.refresh.mockResolvedValue(null);
    await expect(stopAgent(api, "missing")).rejects.toThrow("no longer available");
  });

  const running = (turnId: string | null, permissionId: string | null) => ({
    agent: { status: "running", activeTurn: turnId ? { turnId } : null, pendingPermissions: permissionId ? [{ id: permissionId }] : [] },
  });

  it("denies the confirmed permission when the turn and permission snapshot still match", async () => {
    const handle = { refresh: vi.fn().mockResolvedValue(running("one", "first")), reload: vi.fn(), respondToPermission: vi.fn() };
    const api = { agents: { ref: () => handle } } as never;
    await expect(stopAgent(api, "agent", { turnId: "one", permissionIds: ["first"] })).resolves.toEqual({ stopped: true });
    expect(handle.respondToPermission).toHaveBeenCalledWith({ requestId: "first", response: { behavior: "deny", interrupt: true, message: "Interrupted by the user." } });
  });

  it.each([
    ["same turn, different permission", running("one", "two"), { turnId: "one", permissionIds: ["first"] }],
    ["new permission after the dialog", running("one", "late"), { turnId: "one", permissionIds: [] }],
    ["new turn after an unknown turn id", running("two", null), { turnId: null, permissionIds: [] }],
    ["confirmed permission replaced without a turn id", running(null, "two"), { turnId: null, permissionIds: ["first"] }],
  ] as const)("refuses a stale Stop confirmation: %s", async (_name, snapshot, expected) => {
    const handle = { refresh: vi.fn().mockResolvedValue(snapshot), reload: vi.fn(), respondToPermission: vi.fn() };
    const api = { agents: { ref: () => handle } } as never;
    await expect(stopAgent(api, "agent", expected)).resolves.toEqual({ stopped: false, reason: "changed" });
    expect(handle.respondToPermission).not.toHaveBeenCalled();
    expect(handle.reload).not.toHaveBeenCalled();
  });

  it("does not reload after a deny race that reveals a different permission", async () => {
    const handle = {
      refresh: vi.fn().mockResolvedValueOnce(running("one", "first")).mockResolvedValueOnce(running("one", "second")),
      reload: vi.fn(),
      respondToPermission: vi.fn().mockRejectedValue(new Error("resolved")),
    };
    const api = { agents: { ref: () => handle } } as never;
    await expect(stopAgent(api, "agent", { turnId: "one", permissionIds: ["first"] })).resolves.toEqual({ stopped: false, reason: "changed" });
    expect(handle.reload).not.toHaveBeenCalled();
  });

  it("does not reload when a deny race leaves no permission and no turn id evidence", async () => {
    const handle = {
      refresh: vi.fn().mockResolvedValueOnce(running(null, "first")).mockResolvedValueOnce(running(null, null)),
      reload: vi.fn(),
      respondToPermission: vi.fn().mockRejectedValue(new Error("resolved")),
    };
    const api = { agents: { ref: () => handle } } as never;
    await expect(stopAgent(api, "agent", { turnId: null, permissionIds: ["first"] })).resolves.toEqual({ stopped: false, reason: "changed" });
    expect(handle.reload).not.toHaveBeenCalled();
  });
});
