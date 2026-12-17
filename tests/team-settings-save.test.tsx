import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { TeamSheet } from "../client/teams/TeamSheet";

const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("react-native", () => ({ View: "View" }));
vi.mock("@getpaseo/plugin/client/ui", async () => {
  const React = await import("react");
  return { Modal: Object.assign(({ children }: { children: React.ReactNode }) => React.createElement("Modal", null, children), { Content: "ModalContent" }), SettingsAction: "SettingsAction", SettingsCard: "SettingsCard", SettingsRow: "SettingsRow", SettingsSection: "SettingsSection", SettingsSelect: "SettingsSelect", SettingsSwitch: "SettingsSwitch", useToast: () => toast };
});
vi.mock("../client/Avatar", () => ({ TeamLogo: "TeamLogo" }));
vi.mock("../client/native", () => ({ errorText: String, nativeTokens: () => ({ dark: false }) }));
vi.mock("../client/panel/controls", () => ({ Button: "Button", InputField: "InputField", SheetActions: "SheetActions", TextAreaField: "TextAreaField" }));
vi.mock("../client/panel/picture", () => ({ ColourRow: "ColourRow", pickPicture: vi.fn(), PictureSource: "PictureSource" }));
vi.mock("../client/web", () => ({ canPickImages: () => false }));
vi.mock("../client/i18n", () => ({ t: (value: string) => value }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReactTestRenderer | undefined;
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; toast.error.mockReset(); });

it("keeps the team editor open on save failure and closes it after a successful save", async () => {
  const onClose = vi.fn();
  const onSave = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const group = { id: "team-test", name: "Team", memberIds: [], leadId: null, instructions: "", createdAt: "2026-01-01", updatedAt: "2026-01-01" };
  await act(async () => { root = create(<TeamSheet colors={{} as never} group={group as never} groups={[]} bots={[]} onClose={onClose} onSave={onSave} />); });
  const save = () => root!.root.findByProps({ label: "Save" });
  await act(async () => { save().props.onPress(); });
  expect(onClose).not.toHaveBeenCalled();
  await act(async () => { save().props.onPress(); });
  expect(onClose).toHaveBeenCalledTimes(1);
});
