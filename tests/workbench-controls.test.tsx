import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { HeaderButton } from "../client/ui/HeaderButton";

vi.mock("react-native", () => ({ Pressable: "Pressable" }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: "Icon" }));
vi.mock("../client/native", () => ({ nativeTokens: () => ({ interactionHighlight: "#eee", foregroundExtraMuted: "#777" }), useHover: () => ({ hovered: false, hoverProps: {} }) }));
vi.mock("../client/ui/Tooltip", () => ({ tooltip: () => ({}) }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReactTestRenderer | undefined;
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; });

it("gives compact header controls a 44 point touch target and a label", async () => {
  await act(async () => { root = create(<HeaderButton colors={{} as never} compact icon="Search" label="Find in chat" onPress={() => {}} />); });
  const button = root!.root.findByType("Pressable" as never);
  expect(button.props.accessibilityLabel).toBe("Find in chat");
  expect(button.props.style({ pressed: false })).toMatchObject({ width: 44, height: 44 });
});
