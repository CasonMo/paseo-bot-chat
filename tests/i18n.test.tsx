import { readFileSync } from "node:fs";
import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it } from "vitest";
import { PluginTranslationProvider, PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { AppI18n, resolveLocale, screenTitle, t } from "../client/i18n";
import { ja } from "../client/i18n.ja";
import { ko } from "../client/i18n.ko";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: ReactTestRenderer | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
});

function localeSource(initial: string) {
  const listeners = new Set<() => void>();
  const source = {
    locale: initial,
    getLocale: () => source.locale,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set: (next: string) => {
      source.locale = next;
      for (const listener of listeners) listener();
    },
  };
  return source;
}

function Probe() {
  return React.createElement("probe", null, `${t("Settings")}|${t("{{count}} unread", { count: 3 })}|${t("unused key")}`);
}

async function mount(initial: string) {
  const source = localeSource(initial);
  const runtime = new PluginTranslationRuntime(source);
  await act(async () => {
    root = create(
      <PluginTranslationProvider runtime={runtime}>
        <AppI18n>
          <Probe />
        </AppI18n>
      </PluginTranslationProvider>,
    );
  });
  return { source, runtime };
}

function probeText(): string {
  return root!.root.findByType("probe" as never).props.children as string;
}

function placeholders(value: string): string {
  return [...value.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]).sort().join(",");
}

function sourceZh(): Map<string, string> {
  const source = readFileSync(new URL("../client/i18n.tsx", import.meta.url), "utf8");
  const start = source.indexOf("const zh: Record<string, string> = {");
  const body = source.slice(start, source.indexOf("\n};", start));
  const entries = new Map<string, string>();
  for (const match of body.matchAll(/"((?:[^"\\]|\\.)*)"\s*:\s*"((?:[^"\\]|\\.)*)"/g)) {
    entries.set(JSON.parse(`"${match[1]}"`), JSON.parse(`"${match[2]}"`));
  }
  return entries;
}

describe("app language resolution", () => {
  it("maps Paseo locale tags to the bundled UI languages", () => {
    expect(resolveLocale("en")).toBe("en");
    expect(resolveLocale("en-US")).toBe("en");
    expect(resolveLocale("zh")).toBe("zh");
    expect(resolveLocale("zh-CN")).toBe("zh");
    expect(resolveLocale("zh-TW")).toBe("zh");
    expect(resolveLocale("ja")).toBe("ja");
    expect(resolveLocale("ja-JP")).toBe("ja");
    expect(resolveLocale("ko")).toBe("ko");
    expect(resolveLocale("ko-KR")).toBe("ko");
    expect(resolveLocale("fr")).toBe("en");
  });

  it("switches the UI text, screen titles and fallback when Paseo changes language", async () => {
    const { source, runtime } = await mount("en");
    expect(probeText()).toBe("Settings|3 unread|unused key");

    await act(async () => source.set("ja"));
    expect(probeText()).toBe("設定|未読 3 件|unused key");
    expect(runtime.resolve(screenTitle("Bots"), "ja")).toBe("ボット");
    expect(runtime.resolve(screenTitle("Bots"), "ja-JP")).toBe("ボット");
    expect(runtime.resolve(screenTitle("Routines"), "ja")).toBe("ルーティン");

    await act(async () => source.set("ko"));
    expect(probeText()).toBe("설정|읽지 않음 3개|unused key");
    expect(runtime.resolve(screenTitle("Bots"), "ko")).toBe("봇");
    expect(runtime.resolve(screenTitle("Bots"), "ko-KR")).toBe("봇");
    expect(runtime.resolve(screenTitle("Routines"), "ko")).toBe("루틴");

    await act(async () => source.set("zh-CN"));
    expect(probeText()).toBe("设置|3 条未读|unused key");

    await act(async () => source.set("fr"));
    expect(probeText()).toBe("Settings|3 unread|unused key");
    runtime.dispose();
  });
});

describe("bundled UI dictionaries", () => {
  it("cover every source string with matching placeholders", () => {
    const zh = sourceZh();
    const missingJa: string[] = [];
    const missingKo: string[] = [];
    const mismatchedJa: string[] = [];
    const mismatchedKo: string[] = [];
    for (const [key] of zh) {
      if (typeof ja[key] !== "string" || !ja[key]) missingJa.push(key);
      if (typeof ko[key] !== "string" || !ko[key]) missingKo.push(key);
      if (ja[key] && placeholders(ja[key]) !== placeholders(key)) mismatchedJa.push(key);
      if (ko[key] && placeholders(ko[key]) !== placeholders(key)) mismatchedKo.push(key);
    }
    expect(missingJa).toEqual([]);
    expect(missingKo).toEqual([]);
    expect(mismatchedJa).toEqual([]);
    expect(mismatchedKo).toEqual([]);
    expect(Object.keys(ja)).toHaveLength(zh.size);
    expect(Object.keys(ko)).toHaveLength(zh.size);
  });

  it("lists Japanese and Korean plugin descriptions in the manifest", () => {
    const manifest = JSON.parse(readFileSync(new URL("../paseo-plugin.json", import.meta.url), "utf8")) as {
      translations?: Record<string, { name?: string; description?: string }>;
    };
    expect(manifest.translations?.ja?.name).toBe("Bot Chat");
    expect(manifest.translations?.ko?.name).toBe("Bot Chat");
    expect(manifest.translations?.ja?.description).toContain("Paseo");
    expect(manifest.translations?.ko?.description).toContain("Paseo");
  });
});
