#!/usr/bin/env bun
// Build the example: a static page in example/dist showing the text of
// README.md with every line that is wider than WIDTH cells compressed to
// exactly WIDTH, using the library to choose the ligatures.
//
// Lines without enough ligatures to get there are compressed as far as they
// will go, listed, and make the build exit with an error.
//
// Run through `bun run example`, which builds the fonts and the library first.

import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compressTo } from "../lib/index.js";

const WIDTH = 75;
const FONT = "CascadiaBurning-Regular.ttf";
const LIGATURED_FONT = "CascadiaBurningLigatured-Regular.ttf";

const ROOT = join(import.meta.dir, "..");
const OUT = join(import.meta.dir, "dist");

const escapeHtml = (text) => text.replace(/[&<>]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char]);

const lines = readFileSync(join(ROOT, "README.md"), "utf8").trimEnd().split("\n");
const failures = [];
const html = lines.map((line, number) => {
  let starts;
  for (let width = WIDTH; !starts; width += 0.5) {
    try {
      starts = compressTo(line, width, number);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      if (width === WIDTH) failures.push(`  line ${number + 1}: ${error.message}\n    ${line}`);
    }
  }
  // Wrap each chosen pair in a span that switches it to the ligatured font.
  let out = "";
  let end = 0;
  for (const start of starts) {
    out += `${escapeHtml(line.slice(end, start))}<span class="l">${escapeHtml(line.slice(start, start + 2))}</span>`;
    end = start + 2;
  }
  return out + escapeHtml(line.slice(end));
});

mkdirSync(OUT, { recursive: true });
// The fonts keep their names between builds, so each URL carries a hash of the
// file to stop browsers showing a cached copy of an older build.
const fontUrl = (font) => {
  copyFileSync(join(ROOT, "dist", font), join(OUT, font));
  return `${font}?${Bun.hash(readFileSync(join(OUT, font))).toString(36)}`;
};
writeFileSync(
  join(OUT, "index.html"),
  `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cascadia Burning</title>
<style>
  @font-face { font-family: "Cascadia Burning"; src: url("${fontUrl(FONT)}"); }
  @font-face { font-family: "Cascadia Burning Ligatured"; src: url("${fontUrl(LIGATURED_FONT)}"); }
  body { margin: 2rem; background: #c9c7c2; color: #1c1b19; }
  /* One "ch" is one cell: the white stops exactly ${WIDTH} cells in, so anything on the grey is too long. */
  pre { width: ${WIDTH}ch; margin: 0 auto; padding: 2rem 0 2rem 2rem; background: #fff; font: 16px/1.5 "Cascadia Burning"; }
  .l { font-family: "Cascadia Burning Ligatured"; }
</style>
<pre>${html.join("\n")}</pre>
</html>
`,
);
if (failures.length) {
  console.error(`example/dist/index.html: ${failures.length} lines cannot be compressed to ${WIDTH}:\n${failures.join("\n")}`);
  process.exit(1);
}
console.log(`example/dist/index.html: ${lines.length} lines, none wider than ${WIDTH}`);
