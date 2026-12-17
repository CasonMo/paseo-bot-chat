import { createHash } from "node:crypto";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Avatar, AvatarTheme, TeamLogo } from "../client/Avatar";
import { GroupChatAvatar } from "../client/GroupChatAvatar";
import { makeBot } from "./helpers";

const platform = vi.hoisted(() => ({ OS: "web" }));
vi.mock("react-native", () => ({ Image: "Image", View: "View", Platform: platform }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: "Icon" }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReactTestRenderer | undefined;
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; platform.OS = "web"; });
const avatar = { seed: "chat-preserved", palette: 2, shape: "circle" as const, imageUrl: null };
const image = () => root!.root.findByType("Image" as never);

describe("avatar presentation", () => {
  it.each(["web", "ios", "android"])("renders the 3D artwork on %s", async (os) => {
    platform.OS = os;
    await act(async () => { root = create(<Avatar avatar={avatar} size={60} />); });
    expect(image().props.source.uri).toMatch(/^data:image\/png;base64,/);
    expect(image().props.resizeMode).toBe("cover");
    expect(image().props.style).toMatchObject({ width: 60, height: 60 });
  });

  it("keeps the previous pixel face in chat mode", async () => {
    await act(async () => { root = create(<Avatar avatar={avatar} size={28} variant="chat" />); });
    const light = createHash("sha256").update(image().props.source.uri).digest("hex");
    expect(light).toBe("5ddc24b5fcb759dfd21b83a1100ba5b99c128326e6b00a5fde97a2b26eeecfd3");
    await act(async () => { root!.update(<AvatarTheme dark><Avatar avatar={avatar} size={28} variant="chat" /></AvatarTheme>); });
    const dark = createHash("sha256").update(image().props.source.uri).digest("hex");
    expect(dark).toBe("ba8113f5b1454ae7906439fc5638fa2c9f0c601cdf61afae437172c8134868ea");
  });

  it("preserves custom pictures and falls back when they fail", async () => {
    const custom = { ...avatar, imageUrl: "https://example.com/picture.png", shape: "square" as const };
    await act(async () => { root = create(<Avatar avatar={custom} size={40} />); });
    expect(image().props.source.uri).toBe(custom.imageUrl);
    expect(image().props.style.borderRadius).toBe(4.8);
    await act(async () => { image().props.onError(); });
    expect(image().props.source.uri).toMatch(/^data:image\/png;base64,/);
  });

  it("renders geometric team marks and keeps custom team pictures", async () => {
    const group = { id: "team-test", logo: { seed: "team-test", palette: 3, imageUrl: null } };
    await act(async () => { root = create(<TeamLogo group={group} size={24} />); });
    const svg = root!.root.findByType("Icon" as never).props.icon.svg;
    expect(svg).toContain('<circle cx="32" cy="32" r="32"');
    await act(async () => { root!.update(<TeamLogo group={{ ...group, logo: { ...group.logo, imageUrl: "https://example.com/team.png" } }} size={24} />); });
    expect(image().props.source.uri).toBe("https://example.com/team.png");
  });

  it("composes nine current bot portraits inside a group chat avatar", async () => {
    const bots = Array.from({ length: 10 }, (_, index) => makeBot({ id: "bot-" + index }));
    await act(async () => { root = create(<GroupChatAvatar colors={{} as never} groupChat={{ members: bots.map(bot => ({ botId: bot.id })) }} bots={bots} size={30} />); });
    const pictures = root!.root.findAllByType("Image" as never);
    expect(pictures).toHaveLength(9);
    for (const picture of pictures) {
      expect(picture.props.source.uri).toMatch(/^data:image\/png;base64,/);
      expect(picture.props.resizeMode).toBe("cover");
    }
  });
});
