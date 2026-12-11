// Draws the README graphics as SVG, in a light and a dark version:
//   node scripts/readme-art.mjs
// writes docs/banner-{light,dark}.svg and docs/how-it-works-{light,dark}.svg.
// PNGs for the README are rendered with WebKit (macOS only):
//   swift scripts/svg2png.swift docs/banner-light.svg docs/banner-light.png 1280 380 1
//   swift scripts/svg2png.swift docs/how-it-works-light.svg docs/how-it-works-light.png 1280 470 1
// and the same for the dark files. The pictures are illustrations, not data.
import { writeFileSync } from "node:fs";

const THEMES = {
  light: { bg: "#ffffff", fg: "#191919", muted: "#5c5c5c", line: "#d9d9d9", card: "#f6f6f6", accent: "#e0611f", pass: "#1a7f37", fail: "#cf222e", dim: 0.3, onAccent: "#191919" },
  dark: { bg: "#0d1117", fg: "#e6edf3", muted: "#9198a1", line: "#30363d", card: "#161b22", accent: "#f0762e", pass: "#3fb950", fail: "#f85149", dim: 0.38, onAccent: "#0d1117" },
};

const SANS = `-apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif`;
const MONO = `ui-monospace, "SF Mono", Menlo, Consolas, monospace`;

const check = (x, y, s) => `<path d="M${x - 0.42 * s} ${y + 0.02 * s}l${0.28 * s} ${0.3 * s}l${0.5 * s} -${0.58 * s}" fill="none" stroke-width="${0.2 * s}" stroke-linecap="round" stroke-linejoin="round"/>`;
const cross = (x, y, s) => `<path d="M${x - 0.34 * s} ${y - 0.34 * s}l${0.68 * s} ${0.68 * s}M${x + 0.34 * s} ${y - 0.34 * s}l-${0.68 * s} ${0.68 * s}" fill="none" stroke-width="${0.2 * s}" stroke-linecap="round"/>`;

/** A filled status circle with a white check or cross. */
function status(t, x, y, r, ok) {
  return `<circle cx="${x}" cy="${y}" r="${r}" fill="${ok ? t.pass : t.fail}"/><g stroke="${t.bg}">${(ok ? check : cross)(x, y, r)}</g>`;
}

function page(t, w, h, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
  <style>
    text { font-family: ${SANS}; fill: ${t.fg}; }
    .mono { font-family: ${MONO}; }
    .muted { fill: ${t.muted}; }
    .accent { fill: ${t.accent}; }
  </style>
  <rect width="${w}" height="${h}" fill="${t.bg}"/>
${body}
</svg>
`;
}

function banner(t) {
  const W = 1280, H = 380, L = 64;
  // P = passed, F = failed and passed on the next try (flaky), X = failed for real.
  const rows = [
    ["test (windows)", "PFPPPFPPPFPP"],
    ["test (macos)", "PPPPFPPPPPPP"],
    ["test (ubuntu)", "PPPPPPPXPPPP"],
    ["lint", "PPPPPPPPPPPP"],
  ];
  const x0 = 831, y0 = 104, step = 34, rowH = 46, r = 11;
  let grid = "";
  rows.forEach(([name, marks], i) => {
    const y = y0 + i * rowH;
    grid += `  <text x="${x0 - 30}" y="${y + 5}" text-anchor="end" class="mono muted" font-size="16">${name}</text>\n`;
    [...marks].forEach((m, c) => {
      const x = x0 + c * step;
      if (m === "F") {
        grid += `  <rect x="${x - r - 5}" y="${y - r - 5}" width="${step + 2 * r + 10}" height="${2 * r + 10}" rx="${r + 5}" fill="none" stroke="${t.accent}" stroke-width="2.5"/>\n  ${status(t, x, y, r, false)}\n`;
      } else if (m === "X") {
        grid += `  ${status(t, x, y, r, false)}\n`;
      } else {
        const afterFlake = marks[c - 1] === "F";
        grid += afterFlake ? `  ${status(t, x, y, r, true)}\n` : `  <circle cx="${x}" cy="${y}" r="${r}" fill="${t.pass}" opacity="${t.dim}"/>\n`;
      }
    });
  });
  const ly = y0 + rows.length * rowH + 12, lx = x0 - r - 5;
  const legend = `  <rect x="${lx}" y="${ly - r - 5}" width="${step + 2 * r + 10}" height="${2 * r + 10}" rx="${r + 5}" fill="none" stroke="${t.accent}" stroke-width="2.5"/>
  ${status(t, lx + r + 5, ly, r, false)}
  ${status(t, lx + r + 5 + step, ly, r, true)}
  <text x="${lx + step + 2 * r + 24}" y="${ly + 5}" font-size="16">failed, then passed on the same commit</text>
  ${status(t, lx + r + 5, ly + 34, r, false)}
  <text x="${lx + 2 * r + 20}" y="${ly + 39}" font-size="16" class="muted">failed for real</text>`;
  return page(t, W, H, `  <rect x="${L}" y="70" width="56" height="6" rx="3" fill="${t.accent}"/>
  <text x="${L - 4}" y="168" font-size="96" font-weight="700" letter-spacing="-1">ciflakes</text>
  <text x="${L}" y="218" font-size="24">Find the GitHub Actions jobs that fail,</text>
  <text x="${L}" y="250" font-size="24">pass on re-run, and waste CI hours.</text>
  <rect x="${L}" y="278" width="176" height="44" rx="8" fill="${t.card}"/>
  <text x="${L + 18}" y="306" font-size="19" class="mono">npx ciflakes</text>
  <text x="${x0 - r - 5}" y="64" font-size="16" class="muted">Your last 30 days of CI, one mark per run</text>
${grid}${legend}`);
}

function howItWorks(t) {
  const W = 1280, H = 470, cw = 384, gap = 32, top = 32, ch = H - 2 * top;
  const cards = [
    { n: "1", title: "Re-run of the same run", sub: ["Someone clicks “Re-run failed jobs”", "and the job passes."], a: ["Attempt 1", false, "14m"], b: ["Attempt 2", true, "13m"], link: "re-run, no new commit", verdict: "Flaky: 14 minutes wasted", flaky: true },
    { n: "2", title: "Another run on the same commit", sub: ["The workflow is triggered again.", "Only push, merge_group and schedule."], a: ["Run 1 · push", false, "14m"], b: ["Run 2 · push", true, "13m"], link: "same commit, new run", verdict: "Flaky: 14 minutes wasted", flaky: true },
    { n: "", title: "Not flaky", sub: ["The job fails in every attempt.", "That is a real failure."], a: ["Attempt 1", false, "14m"], b: ["Attempt 2", false, "14m"], link: "re-run, no new commit", verdict: "Not counted", flaky: false },
  ];
  let out = "";
  cards.forEach((c, i) => {
    const x = gap + i * (cw + gap), px = x + 28, right = x + cw - 28;
    const row = (y, [label, ok, time]) => `  <rect x="${px}" y="${y}" width="${cw - 56}" height="56" rx="10" fill="${t.bg}" stroke="${t.line}"/>
  ${status(t, px + 28, y + 28, 12, ok)}
  <text x="${px + 52}" y="${y + 24}" font-size="15" class="muted">${label}</text>
  <text x="${px + 52}" y="${y + 43}" font-size="17" class="mono">test (windows)</text>
  <text x="${right - 16}" y="${y + 34}" font-size="15" text-anchor="end" class="mono muted">${time}</text>\n`;
    out += `  <rect x="${x}" y="${top}" width="${cw}" height="${ch}" rx="16" fill="${t.card}"/>\n`;
    if (c.n) out += `  <circle cx="${px + 13}" cy="${top + 45}" r="13" fill="${t.accent}"/>\n  <text x="${px + 13}" y="${top + 50.5}" font-size="15" font-weight="700" text-anchor="middle" style="fill:${t.onAccent}">${c.n}</text>\n`;
    out += `  <text x="${c.n ? px + 38 : px}" y="${top + 51}" font-size="18" font-weight="700">${c.title}</text>
  <text x="${px}" y="${top + 86}" font-size="16" class="muted">${c.sub[0]}</text>
  <text x="${px}" y="${top + 108}" font-size="16" class="muted">${c.sub[1]}</text>
  <rect x="${px}" y="${top + 132}" width="100" height="28" rx="14" fill="${t.bg}" stroke="${t.line}"/>
  <circle cx="${px + 16}" cy="${top + 146}" r="4" fill="none" stroke="${t.muted}" stroke-width="2"/>
  <text x="${px + 28}" y="${top + 151}" font-size="14" class="mono muted">a1b2c3d</text>
${row(top + 176, c.a)}  <path d="M${px + 28} ${top + 238}v24" stroke="${t.line}" stroke-width="2" stroke-dasharray="3 4"/>
  <text x="${px + 52}" y="${top + 255}" font-size="15" class="muted">${c.link}</text>
${row(top + 268, c.b)}`;
    const vy = top + 348;
    out += c.flaky
      ? `  <rect x="${px}" y="${vy}" width="${cw - 56}" height="36" rx="18" fill="${t.accent}"/>\n  <text x="${x + cw / 2}" y="${vy + 23.5}" font-size="16" font-weight="700" text-anchor="middle" style="fill:${t.onAccent}">${c.verdict}</text>\n`
      : `  <rect x="${px}" y="${vy}" width="${cw - 56}" height="36" rx="18" fill="none" stroke="${t.line}" stroke-width="1.5"/>\n  <text x="${x + cw / 2}" y="${vy + 23.5}" font-size="16" font-weight="600" text-anchor="middle" class="muted">${c.verdict}</text>\n`;
  });
  return page(t, W, H, out);
}

for (const [name, t] of Object.entries(THEMES)) {
  writeFileSync(new URL(`../docs/banner-${name}.svg`, import.meta.url), banner(t));
  writeFileSync(new URL(`../docs/how-it-works-${name}.svg`, import.meta.url), howItWorks(t));
}
