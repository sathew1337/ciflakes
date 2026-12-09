// Draws the top repositories by hours lost to flaky failures as a 1200x675
// SVG (16:9, the size X and LinkedIn preview without cropping).
//
//   node scripts/research-chart.mjs research/2026-12 > docs/flaky-hours-2026-12.svg
import { readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
if (!dir) throw new Error("usage: node scripts/research-chart.mjs <dir> [count]");
const count = Number(process.argv[3] ?? 15);

// summary.csv quotes only cells with commas; the columns used here never have one.
const [head, ...lines] = readFileSync(join(dir, "summary.csv"), "utf8").trim().split("\n");
const columns = head.split(",");
const rows = lines
  .map((line) => {
    const cells = line.match(/("([^"]|"")*"|[^,]*)(,|$)/g).map((c) => c.replace(/,$/, ""));
    return Object.fromEntries(columns.map((c, i) => [c, cells[i]]));
  })
  .filter((r) => r.wasted_hours !== "")
  .map((r) => ({ repo: r.repo, hours: Number(r.wasted_hours), since: r.since, until: r.until }));
const total = rows.length;
const top = rows.sort((a, b) => b.hours - a.hours).slice(0, count);

const day = (iso) =>
  new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const since = day(rows.map((r) => r.since).sort()[0]);
const until = day(rows.map((r) => r.until).sort().at(-1));
const year = rows[0].until.slice(0, 4);

const W = 1200, H = 675, left = 56, right = 56;
const labelEnd = 262, barStart = 278, valueRoom = 84;
const chartTop = 152, rowH = 30, barH = 20;
const barMax = W - right - valueRoom - barStart;
const scale = barMax / top[0].hours;
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

const bar = (x, y, w, h, r = 4) =>
  `M${x} ${y}h${w - r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 -${r} ${r}h-${w - r}z`;

const marks = top
  .map((r, i) => {
    const y = chartTop + i * rowH;
    const w = Math.max(r.hours * scale, 6);
    const mid = y + barH / 2;
    return [
      `<text x="${labelEnd}" y="${mid}" class="name" text-anchor="end" dominant-baseline="central">${esc(r.repo)}</text>`,
      `<path d="${bar(barStart, y, w, barH)}" class="bar"><title>${esc(r.repo)}: ${r.hours.toFixed(1)} h</title></path>`,
      `<text x="${barStart + w + 8}" y="${mid}" class="value" dominant-baseline="central">${r.hours.toFixed(1)} h</text>`,
    ].join("\n  ");
  })
  .join("\n  ");

const baselineBottom = chartTop + (top.length - 1) * rowH + barH;
console.log(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="t d">
  <title id="t">CI hours lost to flaky failures in 30 days, top ${top.length} of ${total} repositories</title>
  <desc id="d">${top.map((r) => `${esc(r.repo)} ${r.hours.toFixed(1)} hours`).join(", ")}.</desc>
  <style>
    text { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; fill: #191919; }
    .title { font-size: 38px; font-weight: 600; }
    .sub { font-size: 21px; fill: #5c5c5c; }
    .name { font-size: 20px; }
    .value { font-size: 19px; font-weight: 600; font-variant-numeric: tabular-nums; }
    .foot { font-size: 15px; fill: #5c5c5c; }
    .bar { fill: #e0611f; }
    .base { stroke: #d6d6d6; stroke-width: 1; }
  </style>
  <rect width="${W}" height="${H}" fill="#ffffff"/>
  <text x="${left}" y="74" class="title">CI hours lost to flaky failures in 30 days</text>
  <text x="${left}" y="112" class="sub">Top ${top.length} of ${total} popular open-source repositories on GitHub Actions, ${since} to ${until} ${year}</text>
  <line x1="${barStart}" y1="${chartTop - 6}" x2="${barStart}" y2="${baselineBottom + 6}" class="base"/>
  ${marks}
  <text x="${left}" y="${H - 46}" class="foot">Run time of job attempts that failed and then passed when re-run on the same commit. Logs were not read, so infrastructure failures count too.</text>
  <text x="${left}" y="${H - 22}" class="foot">Data: GitHub Actions API, collected with ciflakes 0.1.0 on ${until} ${year}. Method and all ${total} repositories: github.com/sathew1337/ciflakes</text>
</svg>`);
