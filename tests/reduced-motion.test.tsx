import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useReducedMotion } from "../client/reduced-motion";

const native = vi.hoisted(() => ({ enabled: false, listeners: [] as Array<(value: boolean) => void> }));
vi.mock("react-native", () => ({ Platform: { OS: "ios" }, AccessibilityInfo: {
  isReduceMotionEnabled: async () => native.enabled,
  addEventListener: (_type: string, listener: (value: boolean) => void) => { native.listeners.push(listener); return { remove: () => { native.listeners = native.listeners.filter((entry) => entry !== listener); } }; },
} }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReactTestRenderer | undefined;
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; native.enabled = false; native.listeners = []; });
function Probe() { return <Motion value={useReducedMotion()} />; }
function Motion(_props: { value: boolean }) { return null; }

describe("reduced motion", () => {
  it("reads the system preference, tracks changes and unsubscribes", async () => {
    native.enabled = true;
    await act(async () => { root = create(<Probe />); });
    expect(root!.root.findByType(Motion).props.value).toBe(true);
    await act(async () => { native.listeners.forEach((listener) => listener(false)); });
    expect(root!.root.findByType(Motion).props.value).toBe(false);
    await act(async () => { root!.unmount(); });
    root = undefined;
    expect(native.listeners).toHaveLength(0);
  });
});
