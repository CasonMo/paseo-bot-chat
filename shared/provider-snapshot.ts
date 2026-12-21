export interface ProviderSnapshotLike<E extends { provider: string }> {
  entries: readonly E[];
  compactSnapshot?: {
    entries: readonly unknown[];
    thinkingSets?: readonly {
      options: unknown;
      defaultOptionId?: string;
    }[];
  };
}

export function providerSnapshotEntries<E extends { provider: string }>(snapshot: ProviderSnapshotLike<E>): E[] {
  if (snapshot.entries.length > 0 || !snapshot.compactSnapshot) return [...snapshot.entries];
  return snapshot.compactSnapshot.entries.map((value) => {
    if (!value || typeof value !== "object") return value;
    const entry = value as Record<string, unknown>;
    if (!Array.isArray(entry.models)) return entry;
    return {
      ...entry,
      models: entry.models.map((modelValue) => {
        if (!modelValue || typeof modelValue !== "object") return modelValue;
        const { thinkingSet, ...model } = modelValue as Record<string, unknown>;
        if (typeof thinkingSet !== "number") return { provider: entry.provider, ...model };
        const thinking = snapshot.compactSnapshot!.thinkingSets?.[thinkingSet];
        return thinking
          ? {
              provider: entry.provider,
              ...model,
              thinkingOptions: thinking.options,
              ...(thinking.defaultOptionId !== undefined ? { defaultThinkingOptionId: thinking.defaultOptionId } : {}),
            }
          : { provider: entry.provider, ...model };
      }),
    };
  }) as unknown as E[];
}
