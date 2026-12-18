import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppI18n } from "../client/i18n";
import { reportLocaleRpc } from "../shared/rpc";

const state = vi.hoisted(() => ({
  locale: "en",
  report: vi.fn(),
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (rpc: { name: string }) => (rpc.name === reportLocaleRpc.name ? state.report : vi.fn()),
  defineTranslations: ({ resources }: { resources: unknown }) => ({ resources, message: () => "" }),
  useTranslation: () => ({ locale: state.locale, t: () => "" }),
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  state.locale = "en";
  state.report.mockClear();
});

describe("AppI18n locale reporting", () => {
  it("reports the host locale to the server when it changes", () => {
    let tree!: ReactTestRenderer;
    act(() => {
      tree = create(<AppI18n>{null}</AppI18n>);
    });
    expect(state.report).toHaveBeenCalledWith({ locale: "en" });

    act(() => {
      state.locale = "zh";
      tree.update(<AppI18n>{null}</AppI18n>);
    });
    expect(state.report).toHaveBeenCalledWith({ locale: "zh" });
    expect(state.report).toHaveBeenCalledTimes(2);
  });

  it("reports pt-BR unchanged to the server", () => {
    let tree!: ReactTestRenderer;
    act(() => {
      tree = create(<AppI18n>{null}</AppI18n>);
    });
    state.report.mockClear();
    act(() => {
      state.locale = "pt-BR";
      tree.update(<AppI18n>{null}</AppI18n>);
    });
    expect(state.report).toHaveBeenCalledWith({ locale: "pt-BR" });
  });
});
