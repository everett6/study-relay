// Builds a USAAIO day workbook PDF in the same layout as the Day 1–5 LaTeX workbooks
// (A4, Noto Sans, Computer Modern math, navy title, Part 1 drills / Part 2 labs / Part 3 solutions).
// Usage: NODE_PATH=<dir with katex + playwright> node build.mjs days/day06.mjs [outDir]
import { createRequire } from "node:module";
import { writeFileSync, mkdirSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const katex = require("katex");
const { chromium } = require("playwright");
const katexDir = dirname(require.resolve("katex/dist/katex.min.css"));

const src = resolve(process.argv[2]);
const outDir = resolve(process.argv[3] ?? ".");
const wb = (await import(pathToFileURL(src).href)).default;

// $$...$$ display math, $...$ inline math; text inside <pre>/<code> is left alone
function tex(s) {
  if (!s) return "";
  return s.split(/(<pre[\s\S]*?<\/pre>|<code[\s\S]*?<\/code>)/).map((part, i) => {
    if (i % 2) return part;
    return part
      .replace(/\$\$([\s\S]+?)\$\$/g, (_, m) => katex.renderToString(m, { displayMode: true, throwOnError: true }))
      .replace(/\$([^$]+?)\$/g, (_, m) => katex.renderToString(m, { throwOnError: true }));
  }).join("");
}
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const code = (s) => `<pre>${esc(s.replace(/^\n/, "").replace(/\s+$/, ""))}</pre>`;

const problem = (p, i) => `
<div class="problem${p.breakBefore ? " brk" : ""}">
  <p><b>Problem ${i + 1} (${tex(p.title)}).</b> ${tex(p.stem)}</p>
  <ol class="parts">${p.parts.map((x) => `<li>${tex(x)}</li>`).join("")}
    ${p.seed ? `<li><i>Round 2 Seed (${tex(p.seed[0])}):</i> ${tex(p.seed[1])}</li>` : ""}</ol>
  <div class="scratch" style="height:${p.space ?? 150}px"></div>
</div>`;

const lab = (l, i) => `
<h3>Lab ${i + 1}: ${tex(l.title)}</h3>
${tex(l.body)}
${l.code ? code(l.code) : ""}
${l.verify ? `<p><b>Verification Test:</b> ${tex(l.verify)}</p>` : ""}`;

const solution = (s, i) => `
<h3>Solution to Problem ${i + 1}</h3>
${s.map((x) => `<p>${tex(x)}</p>`).join("")}`;

const html = `<!doctype html><html><head><meta charset="utf-8">
<title>USAAIO Day ${wb.day} — ${wb.title}</title>
<link rel="stylesheet" href="${pathToFileURL(join(katexDir, "katex.min.css")).href}">
<style>
@page { size: A4; margin: 25mm 24mm 24mm; }
@font-face { font-family: "WB Sans"; src: local("Noto Sans"), local("NotoSans-Regular"); }
html { font-family: "Noto Sans", sans-serif; font-size: 10pt; line-height: 1.42; color: #000; }
body { margin: 0; }
.title { text-align: center; border-bottom: .6pt solid #000; padding-bottom: 14pt; margin-bottom: 26pt; }
.title h1 { color: #1f3a6e; font-size: 17pt; margin: 0 0 6pt; line-height: 1.2; }
.title .sub { color: #4a5f86; font-size: 11pt; margin: 0 0 4pt; }
.title .parts { font-style: italic; font-size: 8.6pt; margin: 0; }
.title .parts span { margin: 0 8pt; }
h2 { font-size: 13pt; margin: 22pt 0 10pt; }
h3 { font-size: 10.6pt; margin: 16pt 0 6pt; }
p { margin: 0 0 7pt; text-align: justify; hyphens: auto; }
.seed { color: #9b1c1c; font-weight: 700; }
table.obj { border-collapse: collapse; width: 88%; margin: 14pt auto; font-size: 9.6pt; }
table.obj th { text-align: left; border-top: .8pt solid #000; border-bottom: .5pt solid #000; padding: 3pt 6pt; }
table.obj td { vertical-align: top; padding: 3pt 6pt; }
table.obj tr:last-child td { border-bottom: .8pt solid #000; }
table.obj td:last-child { text-align: justify; }
.instr { font-style: italic; }
.problem { break-inside: avoid; margin-bottom: 6pt; }
.brk, .newpage { break-before: page; }
ol.parts { list-style: none; counter-reset: p; padding-left: 26pt; margin: 6pt 0; }
ol.parts > li { counter-increment: p; position: relative; margin-bottom: 5pt; text-align: justify; }
ol.parts > li::before { content: "(" counter(p, lower-alpha) ")"; position: absolute; left: -24pt; }
pre { font-family: "Noto Sans Mono", monospace; font-size: 8.6pt; line-height: 1.35; margin: 6pt 0 8pt; white-space: pre-wrap; break-inside: avoid; }
code { font-family: "Noto Sans Mono", monospace; font-size: 9pt; }
.katex { font-size: 1.08em; }
.katex-display { margin: 6pt 0; }
</style></head><body>
<div class="title">
  <h1>USAAIO Day ${wb.day} — ${tex(wb.title)}</h1>
  <p class="sub">${tex(wb.subtitle)}</p>
  <p class="parts">Part 1: No-Calculator Math (${wb.minutes[0]} mins)<span>|</span>Part 2: ${wb.part2 ?? "Google Colab NumPy"} (${wb.minutes[1]} mins)<span>|</span>Part 3: Deep Review (${wb.minutes[2]} mins)</p>
</div>
<h2>How to Use This Workbook</h2>
<p>${tex(wb.intro)}</p>
<table class="obj"><tr><th>Block</th><th>Duration</th><th>Core Objective</th></tr>
${wb.blocks.map((b, i) => `<tr><td>${["Part 1: Paper Drills", "Part 2: Colab Labs", "Part 3: Deep Review"][i]}</td><td>${wb.minutes[i]} mins</td><td>${tex(b)}</td></tr>`).join("")}
</table>
<h2 class="newpage">Part 1: No-Calculator First-Principles Drills (${wb.problems.length} Problems)</h2>
<p class="instr">Instructions: Show every intermediate step in the scratchwork space below each problem, and write a clear 1–2 sentence answer for every “Round 2 Seed” question. No calculators allowed.</p>
${wb.problems.map(problem).join("")}
<h2 class="newpage">Part 2: ${wb.part2Title ?? "Google Colab NumPy Implementation Labs"}</h2>
<p class="instr">Instructions: Open Google Colab with AI completion disabled (Tools → Settings → Editor). ${tex(wb.labInstr ?? "Implement every function cleanly from its mathematical specification with zero <code>for</code> loops over samples or features.")}</p>
${wb.labs.map(lab).join("")}
<h2 class="newpage">Part 3: AoPS-Style Solutions &amp; Deep Walkthroughs</h2>
<p class="instr">${tex(wb.reviewIntro)}</p>
${wb.solutions.map(solution).join("")}
<h3>Reference Code for Part 2 Labs</h3>
${code(wb.reference)}
</body></html>`;

mkdirSync(outDir, { recursive: true });
const name = `USAAIO Day ${wb.day} ${wb.fileTitle} Workbook 200  Round 2 Bridge`;
const htmlPath = join(outDir, `.${name}.html`);
writeFileSync(htmlPath, html.replace(/<span class="seedmark">/g, '<span class="seed">'));
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(pathToFileURL(htmlPath).href, { waitUntil: "networkidle" });
await page.pdf({ path: join(outDir, `${name}.pdf`), format: "A4", printBackground: true, preferCSSPageSize: true,
  displayHeaderFooter: true, headerTemplate: "<span></span>",
  footerTemplate: '<div style="width:100%;text-align:center;font-family:Noto Sans;font-size:9pt"><span class="pageNumber"></span></div>' });
await browser.close();
console.log(join(outDir, `${name}.pdf`));
