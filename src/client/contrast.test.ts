/**
 * WCAG 2.2 AA colour contrast for the theme tokens in styles.css :root. Text needs 4.5:1 against
 * the surfaces it sits on (1.4.3); borders and icons that carry meaning need 3:1 (1.4.11).
 * Fix a failure by changing the token, not by overriding one element.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";

const css = readFileSync(path.join(__dirname, "styles.css"), "utf-8");
const rootBlock = css.slice(css.indexOf(":root {"), css.indexOf("\n}", css.indexOf(":root {")));

const tokens = new Map<string, string>();
for (const m of rootBlock.matchAll(/(--[\w-]+):\s*([^;]+);/g)) tokens.set(m[1], m[2].trim());

type Rgba = [number, number, number, number];

/** A colour, a bare token name (--accent) or var(--accent), resolved to its value. */
function resolve(value: string): string {
  const v = value.match(/^(?:var\()?(--[\w-]+)\)?$/);
  if (!v) return value;
  const next = tokens.get(v[1]);
  if (!next) throw new Error(`Unknown token ${v[1]}`);
  return resolve(next);
}

function parse(value: string): Rgba {
  const v = resolve(value);
  const hex = v.match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const n = Number.parseInt(hex[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  const rgba = v.match(/^rgba?\(([^)]+)\)$/);
  if (rgba) {
    const [r, g, b, a = 1] = rgba[1].split(",").map((x) => Number(x.trim()));
    return [r, g, b, a];
  }
  throw new Error(`Can't parse colour ${value}`);
}

/** Composite a (possibly translucent) colour over an opaque background. */
function over(fg: Rgba, bg: Rgba): Rgba {
  const a = fg[3];
  return [0, 1, 2].map((i) => fg[i] * a + bg[i] * (1 - a)).concat(1) as Rgba;
}

function luminance([r, g, b]: Rgba): number {
  const f = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function contrast(fg: string, bg: string): number {
  const back = parse(bg);
  const front = over(parse(fg), back);
  const [hi, lo] = [luminance(front), luminance(back)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** [foreground, background] pairs used for normal-size text. */
const TEXT_PAIRS: Array<[string, string]> = [
  ...["--surface", "--app-bg", "--accent-soft"].flatMap((bg): Array<[string, string]> =>
    [
      "--text",
      "--text-muted",
      "--text-faint",
      "--accent",
      "--accent-hover",
      "--red",
      "--amber",
      "--success",
    ].map((fg): [string, string] => [fg, bg]),
  ),
  // Buttons and the sidebar: white (or dimmed white) text on a coloured fill.
  ["#ffffff", "--accent"],
  ["#ffffff", "--accent-hover"],
  ["#ffffff", "--ui-green"],
  ["#ffffff", "--ui-green-hover"],
  ["#ffffff", "--ui-green-active"],
  ["#ffffff", "--red"],
  ["--sidebar-text", "--sidebar-bg"],
  ["--sidebar-text-dim", "--sidebar-bg"],
  ["--sidebar-text-dim", "--sidebar-bg-2"],
  ["--sidebar-text", "--sidebar-active"],
  // Status badges: dark text on a soft fill.
  ["--text", "--green-soft"],
  ["--text", "--red-soft"],
  ["--text", "--amber-soft"],
  ["--text", "--blue-soft"],
  ["--text", "--gray-soft"],
  ["--purple", "--purple-soft"],
];

/** Non-text UI: focus rings, status colours used as icons or borders. */
const UI_PAIRS: Array<[string, string]> = [
  ["--accent", "--surface"],
  ["--accent", "--app-bg"],
  ["--green", "--surface"],
  ["--red", "--surface"],
  ["--amber", "--surface"],
];

describe("theme token contrast (WCAG 2.2 AA)", () => {
  it.each(TEXT_PAIRS)("text %s on %s is at least 4.5:1", (fg, bg) => {
    expect(contrast(fg, bg)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(UI_PAIRS)("UI colour %s on %s is at least 3:1", (fg, bg) => {
    expect(contrast(fg, bg)).toBeGreaterThanOrEqual(3);
  });

  it("knows the formula", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#ffffff", "#ffffff")).toBeCloseTo(1, 5);
  });
});
