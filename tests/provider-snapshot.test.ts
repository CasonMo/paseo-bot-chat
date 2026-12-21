import { describe, expect, it } from "vitest";
import { providerSnapshotEntries } from "../shared/provider-snapshot";

describe("provider snapshot", () => {
  it("expands compact wire snapshots and their thinking sets", () => {
    const entries = providerSnapshotEntries({
      entries: [],
      compactSnapshot: {
        entries: [
          {
            provider: "codex",
            enabled: true,
            models: [{ id: "example/model", label: "Example Model", thinkingSet: 0 }],
          },
        ],
        thinkingSets: [{ options: [{ id: "max", label: "max" }], defaultOptionId: "max" }],
      },
    });

    expect(entries).toEqual([
      {
        provider: "codex",
        enabled: true,
        models: [
          {
            provider: "codex",
            id: "example/model",
            label: "Example Model",
            thinkingOptions: [{ id: "max", label: "max" }],
            defaultThinkingOptionId: "max",
          },
        ],
      },
    ]);
  });
});
