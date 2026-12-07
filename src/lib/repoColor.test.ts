import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

import { repoAccentStyle, repoFrameStyle, repoHeaderStyle, repoHue, repoTintStyle } from "./repoColor";

describe("repoHue", () => {
  it("is deterministic for the same path", () => {
    const path = "C:/repos/demo-app";
    expect(repoHue(path)).toBe(repoHue(path));
  });

  it("stays within a valid hue range", () => {
    const hue = repoHue("C:/repos/demo-app");
    expect(hue).toBeGreaterThanOrEqual(0);
    expect(hue).toBeLessThan(360);
  });

  it("generally differs across different paths", () => {
    const paths = [
      "C:/repos/app-a",
      "C:/repos/app-b",
      "C:/repos/app-c",
      "C:/repos/app-d",
      "C:/repos/app-e",
      "C:/repos/service-x",
      "C:/repos/service-y",
    ];
    const hues = new Set(paths.map(repoHue));
    // Not a strict guarantee for any hash, but a real spread should produce more than one bucket.
    expect(hues.size).toBeGreaterThan(1);
  });

  it("does not collide on display name — only the path matters", () => {
    // Two distinct repo paths that happen to share a display name must still get their own hue
    // whenever the paths themselves differ (this is the whole point of hashing the path).
    const a = repoHue("C:/repos/monorepo-copy-1");
    const b = repoHue("C:/repos/monorepo-copy-2");
    expect(a).not.toBe(b);
  });
});

describe("repoTintStyle / repoAccentStyle", () => {
  it("returns defined styles", () => {
    const tint = repoTintStyle("C:/repos/demo-app");
    const accent = repoAccentStyle("C:/repos/demo-app");
    expect(tint).toBeDefined();
    expect(tint.backgroundColor).toBeDefined();
    expect(accent).toBeDefined();
    expect(accent.backgroundColor).toBeDefined();
  });

  it("is deterministic across calls", () => {
    const path = "C:/repos/demo-app";
    expect(repoTintStyle(path)).toEqual(repoTintStyle(path));
    expect(repoAccentStyle(path)).toEqual(repoAccentStyle(path));
  });
});

describe("bold repository headers", () => {
  it("keeps header and frame colors deterministic and in the existing repository hue", () => {
    const path = "/repos/demo-app";
    expect(repoHeaderStyle(path)).toEqual(repoHeaderStyle(path));
    expect(repoHeaderStyle(path).backgroundColor).toBe(`oklch(0.45 0.12 ${repoHue(path)})`);
    expect(repoFrameStyle(path).borderColor).toBe(`oklch(0.55 0.14 ${repoHue(path)})`);
  });

  it("uses the same white header ink in both themes", () => {
    const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
    const inks = [...css.matchAll(/--repo-header-foreground:\s*([^;]+);/g)].map((match) => match[1]?.trim());
    expect(inks.length).toBeGreaterThan(0);
    expect(inks.every((ink) => ink === "oklch(1 0 0)")).toBe(true);
    expect(repoHeaderStyle("/repos/demo-app").color).toBe("var(--repo-header-foreground)");
  });

  it("keeps titles and subdued paths above AA contrast for every generated hue", () => {
    const seen = new Set<number>();
    for (let index = 0; index < 20000 && seen.size < 360; index++) {
      const path = `/repos/demo-${index}`;
      const hue = repoHue(path);
      if (seen.has(hue)) continue;
      seen.add(hue);
      const color = String(repoHeaderStyle(path).backgroundColor);
      const parts = /^oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)$/.exec(color);
      expect(parts, "Header must be opaque OKLCH").not.toBeNull();
      const [lightness, chroma, angle] = parts!.slice(1).map(Number) as [number, number, number];
      const a = chroma * Math.cos(angle * Math.PI / 180);
      const b = chroma * Math.sin(angle * Math.PI / 180);
      const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
      const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
      const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
      // CSS Color 4 OKLab → linear sRGB, clipped to the display gamut.
      const linear = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
        -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
        -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s].map((v) => Math.max(0, Math.min(1, v)));
      const luminance = (rgb: number[]) => rgb.reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i]!, 0);
      const background = luminance(linear);
      expect(1.05 / (background + 0.05), `Title hue ${hue}`).toBeGreaterThanOrEqual(4.5);
      const encoded = linear.map((v) => v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
      const text = encoded.map((v) => 0.85 + 0.15 * v).map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      expect((luminance(text) + 0.05) / (background + 0.05), `Path hue ${hue}`).toBeGreaterThanOrEqual(4.5);
    }
    expect(seen.size).toBe(360);
  });
});
