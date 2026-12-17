import type { PluginTheme } from "@getpaseo/plugin";
import { nativeTokens } from "./native";

type Colors = PluginTheme["colors"];
const cache = new WeakMap<Colors, Colors>();

/** Bot Chat's workbench palette follows the host's light or dark appearance. */
export function workbenchColors(host: Colors): Colors {
  const cached = cache.get(host);
  if (cached) return cached;
  const colors: Colors = nativeTokens(host).dark
    ? { ...host, surface0: "#151f22", surface1: "#1c292d", surface2: "#253438", foreground: "#e3f0ee", foregroundMuted: "#a0b7b8", border: "#34484a", accent: "#6fd4bf", accentForeground: "#10241f" }
    : { ...host, surface0: "#fbfcfc", surface1: "#ffffff", surface2: "#f2f6f6", foreground: "#22343c", foregroundMuted: "#526b73", border: "#dce8e6", accent: "#087e78", accentForeground: "#ffffff" };
  cache.set(host, colors);
  return colors;
}
