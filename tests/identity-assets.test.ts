import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { findSvgIconProblem } from "@getpaseo/plugin";
import { BRAND_ICON_SVG } from "../client/brand-icon";
import { ROBOT_ART } from "../client/robot-art";
import { PALETTE_COUNT } from "../shared/pixel";
import { ROBOT_FACES } from "../shared/robot-portrait";

describe("packaged identity artwork", () => {
  it("loads the same safe mark in the client and plugin assets", () => {
    const svg = readFileSync(new URL("../assets/icon.svg", import.meta.url), "utf8").trim();
    expect(BRAND_ICON_SVG).toBe(svg);
    expect(findSvgIconProblem(svg)).toBeNull();
  });

  it("packages a 512 pixel PNG icon at the manifest path", () => {
    const manifest = JSON.parse(readFileSync(new URL("../paseo-plugin.json", import.meta.url), "utf8"));
    const png = readFileSync(new URL("../" + manifest.icon, import.meta.url));
    expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    expect(png.readUInt32BE(16)).toBe(512);
    expect(png.readUInt32BE(20)).toBe(512);
  });

  it("embeds the complete offline artwork with every face and saved palette", () => {
    expect(ROBOT_ART.images).toHaveLength(60);
    for (const [index, uri] of ROBOT_ART.images.entries()) {
      const data = Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64");
      const path = "../assets/avatars/portrait-" + String(index).padStart(2, "0") + ".png";
      expect(data).toEqual(readFileSync(new URL(path, import.meta.url)));
      expect(data.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      expect(data.readUInt32BE(16)).toBe(ROBOT_ART.tileSize);
      expect(data.readUInt32BE(20)).toBe(ROBOT_ART.tileSize);
    }
    expect(ROBOT_ART.columns).toBe(ROBOT_FACES.length);
    expect(ROBOT_ART.rows).toBe(PALETTE_COUNT);
  });
});
