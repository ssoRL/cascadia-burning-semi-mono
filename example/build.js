#!/usr/bin/env bun
// Build the example: static pages in example/dist.
//
// - index.html: the text of README.md with every line that is wider than
//   WIDTH cells compressed to exactly WIDTH, using the library to choose the
//   ligatures.
// - pairs.html: every pair in ligatures.json, in order, set normally and
//   ligatured, in both styles.
// - next.html: for the lines that cannot be compressed to WIDTH, the pairs
//   that would help the most if they were ligatured next.
//
// Lines without enough ligatures to get to WIDTH are compressed as far as they
// will go, listed, and make the build exit with an error.
//
// Run through `bun run example`, which builds the fonts and the library first.

import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compressTo } from "../lib/index.js";

const WIDTH = 75;
/** Each ligature is half a cell narrower than its two characters apart. */
const SAVING = 0.5;

const ROOT = join(import.meta.dir, "..");
const OUT = join(import.meta.dir, "dist");

const ligatures = JSON.parse(readFileSync(join(ROOT, "ligatures.json"), "utf8"));

const escapeHtml = (text) => text.replace(/[&<>]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char]);

// ---------------------------------------------------------------------------
// Compress the README
// ---------------------------------------------------------------------------

/** `line` with each pair starting at one of `starts` switched to the ligatured font. */
function markUp(line, starts) {
  let out = "";
  let end = 0;
  for (const start of starts) {
    out += `${escapeHtml(line.slice(end, start))}<span class="l">${escapeHtml(line.slice(start, start + 2))}</span>`;
    end = start + 2;
  }
  return out + escapeHtml(line.slice(end));
}

const lines = readFileSync(join(ROOT, "README.md"), "utf8")
  .trimEnd()
  .split("\n")
  .map((text, number) => {
    // Compress as far as the line will go: the first width that works.
    let starts;
    let message;
    let width = WIDTH;
    for (; !starts; width += SAVING) {
      try {
        starts = compressTo(text, width, number);
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        message ??= error.message;
        continue;
      }
      break;
    }
    // `short` is how many more ligatures the line needs to get to WIDTH.
    return { text, number, starts, message, short: (width - WIDTH) / SAVING, html: markUp(text, starts) };
  });
const failures = lines.filter((line) => line.short);

// ---------------------------------------------------------------------------
// Pairs that would help the lines that are still too long
// ---------------------------------------------------------------------------

/**
 * How many times `pair` could be ligatured in `line` if it were added to the
 * end of ligatures.json: only where neither character is already part of a
 * ligature, choosing between overlapping occurrences the way the library does.
 */
function extraUses(line, pair) {
  const taken = new Array(line.text.length).fill(false);
  for (const start of line.starts) taken[start] = taken[start + 1] = true;
  for (let uses = 0; ; uses++) {
    const free = [];
    for (let i = line.text.indexOf(pair); i !== -1; i = line.text.indexOf(pair, i + 1)) {
      if (!taken[i] && !taken[i + 1]) free.push(i);
    }
    if (!free.length) return uses;
    const index = free[line.number % free.length];
    taken[index] = taken[index + 1] = true;
  }
}

/** Every pair of adjacent non-space characters in the lines that are too long. */
const candidates = new Set();
for (const { text } of failures) {
  for (let i = 0; i + 1 < text.length; i++) {
    const pair = text.slice(i, i + 2);
    if (!/\s/.test(pair) && !ligatures.includes(pair)) candidates.add(pair);
  }
}

const suggestions = [...candidates]
  .map((pair) => {
    // A line only benefits from as many ligatures as it is short of.
    const helped = failures
      .map((line) => ({ line, gain: Math.min(extraUses(line, pair), line.short) }))
      .filter(({ gain }) => gain);
    return {
      pair,
      helped,
      gain: helped.reduce((sum, { gain }) => sum + gain, 0),
      finished: helped.filter(({ line, gain }) => gain === line.short).length,
    };
  })
  .filter(({ gain }) => gain)
  .sort((a, b) => b.gain - a.gain || b.finished - a.finished || b.helped.length - a.helped.length);

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

mkdirSync(OUT, { recursive: true });
// The fonts keep their names between builds, so each URL carries a hash of the
// file to stop browsers showing a cached copy of an older build.
const fontFace = (family, font, style) => {
  copyFileSync(join(ROOT, "dist", font), join(OUT, font));
  const url = `${font}?${Bun.hash(readFileSync(join(OUT, font))).toString(36)}`;
  return `@font-face { font-family: "${family}"; font-style: ${style}; src: url("${url}"); }`;
};
const FONT_FACES = [
  fontFace("Cascadia Burning", "CascadiaBurning-Regular.ttf", "normal"),
  fontFace("Cascadia Burning", "CascadiaBurning-Italic.ttf", "italic"),
  fontFace("Cascadia Burning Ligatured", "CascadiaBurningLigatured-Regular.ttf", "normal"),
  fontFace("Cascadia Burning Ligatured", "CascadiaBurningLigatured-Italic.ttf", "italic"),
].join("\n  ");

const PAGES = [
  ["index.html", "Example"],
  ["pairs.html", `Ligatures (${ligatures.length})`],
  ["next.html", `What to ligature next (${failures.length} lines too long)`],
];

function writePage(file, css, body) {
  const nav = PAGES.map(([href, title]) => (href === file ? `<b>${title}</b>` : `<a href="${href}">${title}</a>`));
  writeFileSync(
    join(OUT, file),
    `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cascadia Burning: ${PAGES.find(([href]) => href === file)[1]}</title>
<style>
  ${FONT_FACES}
  body { margin: 2rem; background: #c9c7c2; color: #1c1b19; font: 16px/1.5 "Cascadia Burning"; }
  nav { margin-bottom: 2rem; text-align: center; }
  nav > * { margin: 0 1ch; color: inherit; }
  .l { font-family: "Cascadia Burning Ligatured"; }
  ${css.trim()}
</style>
<nav>${nav.join(" ")}</nav>
${body.trim()}
</html>
`,
  );
}

writePage(
  "index.html",
  `
  /* One "ch" is one cell: the white stops exactly ${WIDTH} cells in, so anything on the grey is too long. */
  pre { width: ${WIDTH}ch; margin: 0 auto; padding: 2rem 0 2rem 2rem; background: #fff; font: inherit; }
`,
  `<pre>${lines.map((line) => line.html).join("\n")}</pre>`,
);

// Each sample sits on its own white box, so the half cell saved is visible.
const sample = (pair, classes) => `<span class="${classes}"><span>${escapeHtml(pair)}</span></span>`;
writePage(
  "pairs.html",
  `
  p { text-align: center; }
  ol { display: grid; grid-template-columns: repeat(auto-fill, minmax(15rem, 1fr)); gap: 1rem; margin: 0; padding: 0; list-style: none; }
  li { padding: 0.5rem 1rem 1rem; background: #e4e2dd; }
  .sample { display: block; margin-top: 0.5rem; font-size: 56px; line-height: 1.3; white-space: nowrap; }
  .sample > span { margin-right: 0.5ch; }
  .sample > span > span { background: #fff; }
  .i { font-style: italic; }
`,
  `
<p>Every pair in ligatures.json, most desirable first: normal on the left, ligatured on the right.</p>
<ol>
${ligatures
  .map(
    (pair, index) =>
      `<li>${index + 1}. ${escapeHtml(pair)}` +
      ["", " i"].map((style) => `<span class="sample${style}">${sample(pair, "")}${sample(pair, "l")}</span>`).join("") +
      "</li>",
  )
  .join("\n")}
</ol>
`,
);

const cells = (halves) => `${halves * SAVING} ${halves === 2 ? "cell" : "cells"}`;
const lineLink = (line) => `<a href="#line-${line.number + 1}">${line.number + 1}</a>`;
writePage(
  "next.html",
  `
  main { width: ${WIDTH + 12}ch; margin: 0 auto; }
  a { color: inherit; }
  table { width: 100%; border-collapse: collapse; background: #e4e2dd; }
  th, td { padding: 0.25rem 1ch; border-bottom: 1px solid #c9c7c2; text-align: left; vertical-align: baseline; }
  td.pair { font-size: 40px; line-height: 1.2; white-space: pre; }
  td.pair span { background: #fff; }
  td { white-space: nowrap; }
  td:nth-child(n + 3) { white-space: normal; }
  h2 { font: inherit; font-weight: bold; margin: 2rem 0 0.5rem; }
  /* As on the example page: the white is ${WIDTH} cells wide. */
  pre { width: ${WIDTH}ch; margin: 0; padding: 0.5rem 0 0.5rem 1ch; background: #fff; font: inherit; }
  .line { margin-bottom: 1.5rem; }
`,
  failures.length
    ? `
<main>
<p>${failures.length} lines of README.md cannot be compressed to ${WIDTH} cells with the ligatures there are.
These are the pairs in those lines that are not ligatures yet, by how much each would help if it alone were
added to the end of ligatures.json. A pair only counts where neither character is already in a ligature, and
a line only counts for as much as it is still too long.</p>
<table>
<tr><th>Pair</th><th>Saves</th><th>Lines helped</th><th>Lines brought to ${WIDTH}</th></tr>
${suggestions
  .map(
    ({ pair, helped, gain, finished }) =>
      `<tr><td class="pair"><span>${escapeHtml(pair)}</span></td><td>${cells(gain)}</td>` +
      `<td>${helped.map(({ line }) => lineLink(line)).join(", ")}</td>` +
      `<td>${finished ? helped.filter(({ line, gain }) => gain === line.short).map(({ line }) => lineLink(line)).join(", ") : ""}</td></tr>`,
  )
  .join("\n")}
</table>
<h2>The lines that are too long</h2>
${failures
  .map((line) => {
    const pairs = suggestions.filter(({ helped }) => helped.some((entry) => entry.line === line)).map(({ pair }) => escapeHtml(pair));
    return (
      `<div class="line" id="line-${line.number + 1}">Line ${line.number + 1}: ${cells(line.short)} too long. ` +
      `Pairs that would help: ${pairs.join(" ") || "none"}<pre>${line.html}</pre></div>`
    );
  })
  .join("\n")}
</main>
`
    : `<main><p>Every line of README.md compresses to ${WIDTH} cells: nothing more is needed.</p></main>`,
);

console.log(`example/dist: ${PAGES.map(([file]) => file).join(", ")}`);
if (failures.length) {
  const list = failures.map((line) => `  line ${line.number + 1}: ${line.message}\n    ${line.text}`);
  console.error(`example/dist/index.html: ${failures.length} lines cannot be compressed to ${WIDTH}:\n${list.join("\n")}`);
  console.error(`The most helpful pairs to ligature next (example/dist/next.html): ${suggestions.slice(0, 10).map(({ pair }) => pair).join(" ")}`);
  process.exit(1);
}
console.log(`example/dist/index.html: ${lines.length} lines, none wider than ${WIDTH}`);
