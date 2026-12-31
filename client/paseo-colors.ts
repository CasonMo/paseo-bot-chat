import type { PluginTheme } from "@getpaseo/plugin";

type Colors = PluginTheme["colors"];

// Values mirror Paseo's own app styles (packages/app/src/styles/theme.ts and the
// sidebar, agent-stream and composer components) so the Bots surface reads as native.

type Rgba = [number, number, number, number];

function parseColor(color: string): Rgba | null {
  const value = color.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(value);
  if (hex) {
    let digits = hex[1]!;
    if (digits.length === 3) digits = digits.split("").map((d) => d + d).join("");
    const n = parseInt(digits.slice(0, 6), 16);
    const alpha = digits.length === 8 ? parseInt(digits.slice(6), 16) / 255 : 1;
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, alpha];
  }
  const rgb = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)$/i.exec(value);
  if (rgb) {
    const alpha = rgb[4] ? (rgb[4].endsWith("%") ? parseFloat(rgb[4]) / 100 : parseFloat(rgb[4])) : 1;
    return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), alpha];
  }
  return null;
}

export function withAlpha(color: string, alpha: number): string {
  const c = parseColor(color);
  return c ? `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${alpha})` : color;
}

function isDark(colors: Colors): boolean {
  const c = parseColor(colors.surface0);
  if (!c) return true;
  return (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255 < 0.5;
}

function linearize(channel: number): number {
  const s = channel / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function delinearize(value: number): number {
  const s = value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055;
  return Math.min(1, Math.max(0, s)) * 255;
}

function luminance(color: string): number | null {
  const c = parseColor(color);
  return c ? 0.2126 * linearize(c[0]) + 0.7152 * linearize(c[1]) + 0.0722 * linearize(c[2]) : null;
}

function hex(rgb: readonly number[]): string {
  return `#${rgb.slice(0, 3).map((channel) => Math.min(255, Math.max(0, Math.round(channel))).toString(16).padStart(2, "0")).join("")}`;
}

/** Paseo's mixHexColors: `amount` of the way from `color` toward `toward`. */
function mixToward(color: string, toward: string, amount: number): string {
  const from = parseColor(color);
  const goal = parseColor(toward);
  if (!from || !goal) return color;
  return hex([0, 1, 2].map((i) => from[i]! + (goal[i]! - from[i]!) * amount));
}

function contrastRatio(a: string, b: string): number | null {
  const first = luminance(a);
  const second = luminance(b);
  if (first === null || second === null) return null;
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

/** Paseo's stepContrast: moves `color` toward `toward` until it sits at `ratio` WCAG contrast. */
function stepContrast(color: string, toward: string, ratio: number): string {
  const from = parseColor(color);
  const goal = parseColor(toward);
  const fromLuminance = luminance(color);
  const goalLuminance = luminance(toward);
  if (!from || !goal || fromLuminance === null || goalLuminance === null || goalLuminance === fromLuminance) return color;
  const target = goalLuminance > fromLuminance ? ratio * (fromLuminance + 0.05) - 0.05 : (fromLuminance + 0.05) / ratio - 0.05;
  const amount = Math.min(1, Math.max(0, (target - fromLuminance) / (goalLuminance - fromLuminance)));
  return hex([0, 1, 2].map((i) => delinearize(linearize(from[i]!) + (linearize(goal[i]!) - linearize(from[i]!)) * amount)));
}

/** Paseo's translucentStep: the foreground alpha whose blend over `surface` sits at `ratio` contrast. */
function translucentStep(surface: string, foreground: string, ratio: number): string {
  let low = 0;
  let high = 1;
  for (let step = 0; step < 8; step++) {
    const middle = (low + high) / 2;
    if ((contrastRatio(surface, mixToward(surface, foreground, middle)) ?? 0) < ratio) low = middle;
    else high = middle;
  }
  return withAlpha(foreground, Number(high.toFixed(3)));
}

/** Paseo's deriveNeutralFills: surface3 and surface4 as contrast steps from the page toward its text. */
function neutralFills(surface0: string, foreground: string, dark: boolean): { surface3: string; surface4: string } {
  const steps = dark ? { surface3: 1.8, surface4: 2.5 } : { surface3: 1.27, surface4: 1.48 };
  const textBound = (contrastRatio(surface0, foreground) ?? 4) / 3.05;
  return {
    surface3: stepContrast(surface0, foreground, Math.max(1.25, Math.min(steps.surface3, textBound))),
    surface4: stepContrast(surface0, foreground, steps.surface4),
  };
}

/** Paseo's deriveTertiaryText: muted text a step toward the background, never below its contrast floor. */
function tertiaryText(muted: string, background: string): string {
  const faded = mixToward(muted, background, 0.35);
  const floor = Math.min(2.55, contrastRatio(background, muted) ?? 0);
  return (contrastRatio(background, faded) ?? 0) >= floor ? faded : stepContrast(background, muted, floor);
}

/**
 * Paseo's borderAccent: themes with an explicit border use a slightly lighter
 * border; themes without one get a translucent foreground step. Keep the
 * translucent branch (Paseo's own derived border is rgba(foreground, alpha)) so
 * the color is not flattened into an opaque hex.
 */
function borderAccent(colors: Colors, dark: boolean): string {
  const border = parseColor(colors.border);
  if (border && border[3] < 1) return translucentStep(colors.surface0, colors.foreground, dark ? 1.16 : 1.2);
  return dark ? mixToward(colors.border, colors.foreground, 0.05) : mixToward(colors.border, colors.surface0, 0.3);
}

/**
 * Paseo theme tokens the plugin theme doesn't carry, derived from the ones it
 * does with Paseo's own rules (packages/app/src/styles/derive-colors.ts):
 * contrast steps for surfaces, sidebar states and tertiary text, and Paseo's
 * fixed status palette.
 */
export interface NativeTokens {
  dark: boolean;
  surfaceSidebar: string;
  surfaceSidebarHover: string;
  surfaceSidebarSelected: string;
  surface3: string;
  surface4: string;
  borderAccent: string;
  foregroundExtraMuted: string;
  interactionHighlight: string;
  statusDotRunning: string;
  statusDotSuccess: string;
  statusDotWarning: string;
  statusDotDanger: string;
  /** Status colours for 12–14pt text: Paseo's status tokens, and its info dot for running. */
  statusTextRunning: string;
  statusTextSuccess: string;
  statusTextWarning: string;
  statusTextDanger: string;
}

const cache = new WeakMap<Colors, NativeTokens>();

export function nativeTokens(colors: Colors): NativeTokens {
  const cached = cache.get(colors);
  if (cached) return cached;
  const dark = isDark(colors);
  const surfaceSidebar = dark ? mixToward(colors.surface0, "#000000", 0.17) : colors.surface2;
  const fills = neutralFills(colors.surface0, colors.foreground, dark);
  const dotRunning = dark ? "#5caaf6" : "#268ae0";
  const dotSuccess = dark ? "#35c264" : "#299f51";
  const dotWarning = dark ? "#db932e" : "#b37824";
  const dotDanger = dark ? "#f7796d" : "#f12e2f";
  const tokens: NativeTokens = {
    dark,
    surfaceSidebar,
    surfaceSidebarHover: stepContrast(surfaceSidebar, colors.foreground, dark ? 1.11 : 1.15),
    surfaceSidebarSelected: stepContrast(surfaceSidebar, colors.foreground, dark ? 1.245 : 1.35),
    surface3: fills.surface3,
    surface4: fills.surface4,
    borderAccent: borderAccent(colors, dark),
    foregroundExtraMuted: tertiaryText(colors.foregroundMuted, colors.surface0),
    interactionHighlight: dark ? "rgba(255, 255, 255, 0.08)" : "rgba(0, 0, 0, 0.06)",
    statusDotRunning: dotRunning,
    statusDotSuccess: dotSuccess,
    statusDotWarning: dotWarning,
    statusDotDanger: dotDanger,
    statusTextRunning: dotRunning,
    statusTextSuccess: colors.statusSuccess,
    statusTextWarning: colors.statusWarning,
    statusTextDanger: colors.statusDanger,
  };
  cache.set(colors, tokens);
  return tokens;
}

/** Paseo's composer placeholder colour (foregroundExtraMuted). */
export function placeholderColor(colors: Colors): string {
  return nativeTokens(colors).foregroundExtraMuted;
}
