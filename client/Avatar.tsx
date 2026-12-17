import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { Image, Platform, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import { BOT_AVATAR_SIZE, botAvatar } from "../shared/bot-avatar";
import { teamEmblem } from "../shared/team-emblem";
import { robotPortrait } from "../shared/robot-portrait";
import { ROBOT_ART } from "./robot-art";
import type { BotAvatar, BotGroup } from "../shared/bot";
import { teamLogoOf } from "../shared/groups";
import type { PixelRun } from "../shared/pixel";
import { pixelSpriteDataUri } from "../shared/pixel-svg";

interface AvatarProps {
  avatar: Pick<BotAvatar, "seed"> & Partial<BotAvatar>;
  size: number;
  /** Overrides the surrounding AvatarTheme; sheets need it, as Paseo draws them outside the plugin's tree on phones. */
  dark?: boolean;
  /** Chat markers retain the established pixel faces. */
  variant?: "bot" | "chat";
  /** Custom pictures sit inside the frame. Built-in robots use the entire slot. */
  pictureFrame?: { imageSize: number; backgroundColor: string; borderColor: string; borderWidth?: number };
}

const AvatarThemeContext = createContext(false);

/** Supplies theme-aware backgrounds to the retained pixel chat markers. */
export function AvatarTheme({ dark, children }: { dark: boolean; children: ReactNode }) {
  return <AvatarThemeContext.Provider value={dark}>{children}</AvatarThemeContext.Provider>;
}

/** Custom pictures and pixel chat markers follow the saved shape. */
function avatarRadius(shape: BotAvatar["shape"] | undefined, size: number): number {
  return shape === "square" ? size * 0.12 : shape === "rounded" ? size * 0.28 : size / 2;
}

export function Avatar({ avatar, size, dark: darkProp, variant = "bot", pictureFrame }: AvatarProps) {
  const themeDark = useContext(AvatarThemeContext);
  const dark = darkProp ?? themeDark;
  const palette = avatar.palette ?? null;
  const [failedImage, setFailedImage] = useState<string | null>(null);
  if (avatar.imageUrl && avatar.imageUrl !== failedImage) {
    const imageSize = pictureFrame?.imageSize ?? size;
    const borderRadius = avatarRadius(avatar.shape, imageSize);
    const picture = <Image
      accessibilityIgnoresInvertColors
      source={{ uri: avatar.imageUrl }}
      onError={() => setFailedImage(avatar.imageUrl ?? null)}
      style={{ width: imageSize, height: imageSize, borderRadius }}
    />;
    if (!pictureFrame) return picture;
    const { backgroundColor, borderColor, borderWidth = 1 } = pictureFrame;
    return (
      <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center", borderRadius, backgroundColor, borderColor, borderWidth }}>
        {picture}
      </View>
    );
  }
  return variant === "chat"
    ? <GeneratedAvatar seed={avatar.seed} palette={palette} dark={dark} size={size} radius={avatarRadius(avatar.shape, size)} />
    : <RobotPortrait seed={avatar.seed} palette={palette} size={size} />;
}

/** Each bundled PNG decodes only one portrait on web and native clients. */
function RobotPortrait({ seed, palette, size }: { seed: string; palette: number | null; size: number }) {
  const portrait = robotPortrait(seed, palette);
  return <Image
    accessibilityElementsHidden
    importantForAccessibility="no-hide-descendants"
    accessibilityIgnoresInvertColors
    source={{ uri: ROBOT_ART.images[portrait.palette * ROBOT_ART.columns + portrait.face]! }}
    resizeMode="contain"
    style={{ width: size, height: size }}
  />;
}

function GeneratedAvatar({ seed, palette, dark, size, radius }: { seed: string; palette: number | null; dark: boolean; size: number; radius: number }) {
  const sprite = useMemo(() => botAvatar(seed, palette, { dark }), [seed, palette, dark]);
  return <PixelSprite sprite={sprite} size={size} radius={radius} inset={false} />;
}

/** A team's custom picture or its seed-selected geometric mark. */
export function TeamLogo({ group, size }: { group: Pick<BotGroup, "id" | "logo">; size: number; dark?: boolean }) {
  const logo = teamLogoOf(group);
  const image = useMemo(() => teamEmblem(logo.seed, logo.palette), [logo.seed, logo.palette]);
  const radius = size / 4;
  if (logo.imageUrl) {
    return <Image accessibilityIgnoresInvertColors source={{ uri: logo.imageUrl }} style={{ width: size, height: size, borderRadius: radius }} />;
  }
  return <Icon icon={{ svg: image.svg }} size={size} />;
}

/**
 * Draws a generated sprite: one View per same-coloured run on a rounded background. Avatars
 * sit inset in their frame except when small; `inset` false fills it (team logos).
 */
export function PixelSprite({ sprite, size, radius = size / 2, grid = BOT_AVATAR_SIZE, inset = true }: { sprite: { background: string; rows: PixelRun[][] }; size: number; radius?: number; grid?: number; inset?: boolean }) {
  const uri = useMemo(() => Platform.OS === "web" ? pixelSpriteDataUri(sprite, size, radius, grid, inset) : null, [sprite, size, radius, grid, inset]);
  // Small avatars (sidebar rows) use the full frame so each sprite pixel stays about one point.
  const inner = !inset || size <= 24 ? size : size * 0.82;
  const pixel = inner / grid;
  if (uri) return <Image accessibilityElementsHidden importantForAccessibility="no-hide-descendants" accessibilityIgnoresInvertColors source={{ uri }} style={{ width: size, height: size, borderRadius: radius }} />;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{ width: size, height: size, borderRadius: radius, backgroundColor: sprite.background, alignItems: "center", justifyContent: "center", overflow: "hidden" }}
    >
      <View style={{ width: inner, height: inner }}>
        {sprite.rows.map((runs, y) =>
          runs.map((run) =>
            run.color ? (
              <View
                key={`${y}-${run.x}`}
                style={{
                  position: "absolute",
                  left: run.x * pixel,
                  top: y * pixel,
                  // Overlap by a hair so fractional pixel sizes don't leave seams.
                  width: run.width * pixel + 0.3,
                  height: pixel + 0.3,
                  backgroundColor: run.color,
                }}
              />
            ) : null,
          ),
        )}
      </View>
    </View>
  );
}
