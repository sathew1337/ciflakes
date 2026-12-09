import { formatRate } from "./report.js";

/** Below 1% green, up to 5% yellow, above that red. */
export function badgeColor(rate: number | null): string {
  if (rate === null) return "#9f9f9f";
  if (rate < 0.01) return "#4c1";
  if (rate <= 0.05) return "#dfb317";
  return "#e05d44";
}

/** Advance widths of Verdana in font units (2048 per em), for the characters a badge uses. */
const VERDANA: Record<string, number> = {
  " ": 720, "%": 2210, ".": 744, "<": 1716, "-": 862, "/": 1047,
  "0": 1302, "1": 1302, "2": 1302, "3": 1302, "4": 1302, "5": 1302, "6": 1302, "7": 1302, "8": 1302, "9": 1302,
  a: 1255, b: 1282, c: 1104, d: 1282, e: 1226, f: 721, g: 1282, h: 1298, i: 563, j: 676, k: 1216, l: 563, m: 1995,
  n: 1298, o: 1238, p: 1282, q: 1282, r: 874, s: 1069, t: 807, u: 1298, v: 1216, w: 1677, x: 1216, y: 1216, z: 1069,
  A: 1401, B: 1405, C: 1434, D: 1550, E: 1294, F: 1177, G: 1565, H: 1532, I: 921, J: 921, K: 1418, L: 1145, M: 1717,
  N: 1532, O: 1600, P: 1235, Q: 1600, R: 1418, S: 1405, T: 1246, U: 1495, V: 1401, W: 2025, X: 1401, Y: 1246, Z: 1405,
};

/** Width of text in Verdana 11px, the font of the badge. */
export function textWidth(text: string): number {
  let units = 0;
  for (const ch of text) units += VERDANA[ch] ?? 1300;
  return Math.round(((units * 11) / 2048) * 10) / 10;
}

/**
 * The rate as the badge shows it. One decimal, like the report, unless the
 * rounding would cross a colour threshold: 0.95% would read "1.0%" on a
 * green badge, so it gets two decimals, rounded down.
 */
export function badgeValue(rate: number | null): string {
  if (rate === null) return "no data";
  const value = formatRate(rate);
  const shown = Number.parseFloat(value.replace("<", "")) / 100;
  if (Number.isNaN(shown) || badgeColor(shown) === badgeColor(rate)) return value;
  return `${(Math.floor(rate * 10_000) / 100).toFixed(2)}%`;
}

const escapeXml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export interface BadgeInput {
  /** Share of job executions that were flaky failures, or null without data. */
  rate: number | null;
  label?: string;
}

/**
 * A flat badge like those of shields.io: a grey label and a coloured value.
 * It draws its own background, so it reads the same on GitHub's light and
 * dark themes.
 */
export function renderBadge({ rate, label = "flaky CI" }: BadgeInput): string {
  const value = badgeValue(rate);
  const pad = 6;
  const lw = Math.round(textWidth(label) + 2 * pad);
  const vw = Math.round(textWidth(value) + 2 * pad);
  const w = lw + vw;
  const text = (t: string, x: number, width: number) =>
    `<text x="${x}" y="15" fill="#010101" fill-opacity=".3" textLength="${width}" lengthAdjust="spacing">${escapeXml(t)}</text>` +
    `<text x="${x}" y="14" textLength="${width}" lengthAdjust="spacing">${escapeXml(t)}</text>`;
  const title = `${label}: ${value}`;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="20" role="img" aria-label="${escapeXml(title)}">` +
    `<title>${escapeXml(title)}</title>` +
    `<linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient>` +
    `<clipPath id="r"><rect width="${w}" height="20" rx="3" fill="#fff"/></clipPath>` +
    `<g clip-path="url(#r)"><rect width="${lw}" height="20" fill="#555"/>` +
    `<rect x="${lw}" width="${vw}" height="20" fill="${badgeColor(rate)}"/>` +
    `<rect width="${w}" height="20" fill="url(#s)"/></g>` +
    `<g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11">` +
    text(label, lw / 2, textWidth(label)) +
    text(value, lw + vw / 2, textWidth(value)) +
    `</g></svg>\n`
  );
}
