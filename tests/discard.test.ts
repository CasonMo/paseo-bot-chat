import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ confirmDialog: vi.fn() }));
vi.mock("../client/native", () => ({ confirmDialog: mocks.confirmDialog }));
vi.mock("../client/i18n", () => ({ t: (value: string, vars?: Record<string, string>) => value.replace(/\{\{(\w+)\}\}/g, (_, key: string) => vars?.[key] ?? "") }));

const { confirmDiscard } = await import("../client/discard");

describe("confirmDiscard", () => {
  beforeEach(() => mocks.confirmDialog.mockReset());

  it("closes without asking when nothing changed", async () => {
    mocks.confirmDialog.mockResolvedValue(false);
    await expect(confirmDiscard(false, "My bot")).resolves.toBe(true);
    expect(mocks.confirmDialog).not.toHaveBeenCalled();
  });

  it("asks before discarding edits and follows the answer", async () => {
    mocks.confirmDialog.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await expect(confirmDiscard(true, "My bot")).resolves.toBe(false);
    expect(mocks.confirmDialog).toHaveBeenCalledWith({ title: "Discard changes", message: "Discard your changes to My bot?", confirmLabel: "Discard", destructive: true });
    await expect(confirmDiscard(true, "My bot")).resolves.toBe(true);
  });
});
