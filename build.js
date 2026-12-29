#!/usr/bin/env bun
// Build "Cascadia Burning": a semi-monospace derivative of Cascadia Code.
//
// Every glyph advances by 0.5, 1 or 1.5 cells (see NARROW / WIDE below).
//
//     bun install
//     bun build.js            # writes dist/CascadiaBurning*-*.ttf
//     bun build.js --install  # ...and copies them to ~/.local/share/fonts
//
// Each style is built twice: the plain font, and a "Ligatured" companion that
// also draws each character pair listed in ligatures.json as a single glyph, half
// a cell narrower than the two characters apart.
// The widths of all characters that are not one cell wide are written to
// src/widths.json for the library.
//
// Upstream Cascadia Code is downloaded once into upstream/. It is licensed under
// the SIL Open Font License 1.1 with the reserved font name "Cascadia Code", so
// the output must keep a different name.
//
// HarfBuzz (WebAssembly) does the heavy lifting: it pins the variable font to a
// static weight and supplies glyph outlines at any weight. This script then
// rewrites the affected tables of the static font directly.

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { unzipSync } from "fflate";
import * as hb from "harfbuzzjs";

const FAMILY = "Cascadia Burning";
const PS_FAMILY = FAMILY.replaceAll(" ", "");
const LIGATURED_FAMILY = `${FAMILY} Ligatured`;

// Characters that take half a cell. They are simply re-centred in the narrower cell.
const NARROW = ",'";
// Characters that take one and a half cells, each with the regular-width letter
// whose stem thickness and side bearings it should match once widened.
// null = stretch horizontally as-is (right for a horizontal bar).
const WIDE = { m: "n", w: "v", M: "H", W: "V", "—": null };

// The lighter source outline also has thinner horizontal and diagonal strokes,
// which stretching does not thicken. Letting the stems come out slightly heavier
// than the reference splits the difference.
const WIDE_STEM_BIAS = 1.08;

const STYLES = [
  { style: "Regular", weight: 400, italic: false },
  { style: "Italic", weight: 400, italic: true },
];
// No bold: every ligature has to fit in every style, and the heavier letters
// leave too little room between them. Any { style, weight, italic } still builds.

const UPSTREAM_VERSION = "2407.24";
const UPSTREAM_URL =
  "https://github.com/microsoft/cascadia-code/releases/download/" +
  `v${UPSTREAM_VERSION}/CascadiaCode-${UPSTREAM_VERSION}.zip`;
const LICENSE_URL = `https://raw.githubusercontent.com/microsoft/cascadia-code/v${UPSTREAM_VERSION}/LICENSE`;

const ROOT = import.meta.dir;
const UPSTREAM = join(ROOT, "upstream");
const DIST = join(ROOT, "dist");
const LIGATURES = join(ROOT, "ligatures.json");
const WIDTHS = join(ROOT, "src", "widths.json");

// ---------------------------------------------------------------------------
// Upstream sources

async function download(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

/** Download the upstream variable fonts and licence, unless already cached. */
async function fetchUpstream() {
  mkdirSync(UPSTREAM, { recursive: true });
  const wanted = { "ttf/CascadiaCode.ttf": "CascadiaCode.ttf", "ttf/CascadiaCodeItalic.ttf": "CascadiaCodeItalic.ttf" };
  if (!Object.values(wanted).every((name) => existsSync(join(UPSTREAM, name)))) {
    console.log(`Downloading ${UPSTREAM_URL}`);
    const files = unzipSync(await download(UPSTREAM_URL), { filter: (file) => file.name in wanted });
    for (const [member, name] of Object.entries(wanted)) writeFileSync(join(UPSTREAM, name), files[member]);
  }
  if (!existsSync(join(UPSTREAM, "OFL.txt"))) writeFileSync(join(UPSTREAM, "OFL.txt"), await download(LICENSE_URL));
}

// ---------------------------------------------------------------------------
// sfnt container

const view = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

function readSfnt(bytes) {
  const v = view(bytes);
  const tables = new Map();
  for (let i = 0; i < v.getUint16(4); i++) {
    const record = 12 + 16 * i;
    const tag = String.fromCharCode(...bytes.subarray(record, record + 4));
    tables.set(tag, bytes.slice(v.getUint32(record + 8), v.getUint32(record + 8) + v.getUint32(record + 12)));
  }
  return tables;
}

function checksum(bytes) {
  const padded = new Uint8Array(Math.ceil(bytes.length / 4) * 4);
  padded.set(bytes);
  const v = view(padded);
  let sum = 0;
  for (let i = 0; i < padded.length; i += 4) sum = (sum + v.getUint32(i)) >>> 0;
  return sum;
}

function writeSfnt(tables) {
  const tags = [...tables.keys()].sort();
  view(tables.get("head")).setUint32(8, 0);
  let offset = 12 + 16 * tags.length;
  const size = offset + tags.reduce((total, tag) => total + Math.ceil(tables.get(tag).length / 4) * 4, 0);
  const out = new Uint8Array(size);
  const v = view(out);
  const log2 = Math.floor(Math.log2(tags.length));
  v.setUint32(0, 0x00010000);
  v.setUint16(4, tags.length);
  v.setUint16(6, 16 << log2);
  v.setUint16(8, log2);
  v.setUint16(10, 16 * tags.length - (16 << log2));
  let headOffset;
  tags.forEach((tag, i) => {
    const data = tables.get(tag);
    const record = 12 + 16 * i;
    out.set([...tag].map((c) => c.charCodeAt(0)), record);
    v.setUint32(record + 4, checksum(data));
    v.setUint32(record + 8, offset);
    v.setUint32(record + 12, data.length);
    out.set(data, offset);
    if (tag === "head") headOffset = offset;
    offset += Math.ceil(data.length / 4) * 4;
  });
  v.setUint32(headOffset + 8, (0xb1b0afba - checksum(out)) >>> 0);
  return out;
}

// ---------------------------------------------------------------------------
// Variable font -> static instance

let subsetModule;

/** Pin the wght axis with HarfBuzz, keeping every glyph and feature but dropping hinting. */
async function instantiate(data, weight) {
  if (!subsetModule) {
    const wasmPath = createRequire(import.meta.url).resolve("harfbuzzjs/dist/harfbuzz-subset.wasm");
    subsetModule = (await WebAssembly.instantiate(readFileSync(wasmPath))).instance.exports;
    subsetModule._initialize?.();
  }
  const h = subsetModule;
  const tag = (s) => [...s].reduce((value, c) => (value << 8) | c.charCodeAt(0), 0);
  const pointer = h.malloc(data.length);
  new Uint8Array(h.memory.buffer).set(data, pointer);
  const blob = h.hb_blob_create(pointer, data.length, 2 /* writable */, 0, 0);
  const face = h.hb_face_create(blob, 0);
  const input = h.hb_subset_input_create_or_fail();
  h.hb_subset_input_keep_everything(input);
  // The upstream TrueType instructions would not fit the reshaped glyphs.
  h.hb_subset_input_set_flags(input, h.hb_subset_input_get_flags(input) | 0x1 /* NO_HINTING */);
  if (!h.hb_subset_input_pin_axis_location(input, face, tag("wght"), weight)) throw new Error("no wght axis");
  const subset = h.hb_subset_or_fail(face, input);
  if (!subset) throw new Error("instancing failed");
  const result = h.hb_face_reference_blob(subset);
  const bytes = new Uint8Array(h.memory.buffer, h.hb_blob_get_data(result, 0), h.hb_blob_get_length(result)).slice();
  h.hb_blob_destroy(result);
  h.hb_face_destroy(subset);
  h.hb_subset_input_destroy(input);
  h.hb_face_destroy(face);
  h.hb_blob_destroy(blob);
  h.free(pointer);
  return bytes;
}

// ---------------------------------------------------------------------------
// Outlines

/** A glyph's outline as TrueType contours: arrays of {x, y, on}. */
function outlineOf(font, glyph) {
  const contours = [];
  for (const { type, values } of font.glyphToJson(glyph)) {
    const contour = contours.at(-1);
    if (type === "M") contours.push([{ x: values[0], y: values[1], on: true }]);
    else if (type === "L") contour.push({ x: values[0], y: values[1], on: true });
    else if (type === "Q") {
      contour.push({ x: values[0], y: values[1], on: false }, { x: values[2], y: values[3], on: true });
    } else if (type === "Z") {
      const first = contour[0];
      const last = contour.at(-1);
      if (contour.length > 1 && last.x === first.x && last.y === first.y) contour.pop();
    } else throw new Error(`unsupported path command ${type}`);
  }
  return contours;
}

/** Apply x' = xx*x + yx*y + dx (y is untouched) and round to the unit grid. */
function transformed(contours, { xx, yx, dx }) {
  return contours.map((contour) =>
    contour.map(({ x, y, on }) => ({ x: Math.round(xx * x + yx * y + dx), y: Math.round(y), on })),
  );
}

/** Flatten a TrueType contour into a polygon (no repeated closing point). */
function flatten(contour) {
  const polygon = [];
  contour.forEach((point, i) => {
    if (point.on) return polygon.push({ x: point.x, y: point.y });
    const from = contour.at(i - 1);
    const to = contour[(i + 1) % contour.length];
    for (let step = 1; step < 12; step++) {
      const t = step / 12;
      const [a, b, c] = [(1 - t) ** 2, 2 * t * (1 - t), t * t];
      polygon.push({ x: a * from.x + b * point.x + c * to.x, y: a * from.y + b * point.y + c * to.y });
    }
  });
  return polygon;
}

/** Measurements of one glyph, in upright (un-slanted) coordinates. */
class Shape {
  constructor(contours, slant) {
    this.polygons = contours.map((contour) => {
      const polygon = flatten(contour);
      polygon.push(polygon[0]);
      return polygon.map(({ x, y }) => ({ x: x - y * slant, y }));
    });
    const xs = this.polygons.flat().map((point) => point.x);
    this.xMin = Math.min(...xs);
    this.xMax = Math.max(...xs);
  }

  /** The inked runs [from, to] along the horizontal line at height y, left to right. */
  runsAt(y) {
    const crossings = [];
    for (const polygon of this.polygons) {
      for (let i = 1; i < polygon.length; i++) {
        const [p, q] = [polygon[i - 1], polygon[i]];
        if ((p.y <= y && y < q.y) || (q.y <= y && y < p.y)) {
          crossings.push({ x: p.x + ((q.x - p.x) * (y - p.y)) / (q.y - p.y), direction: q.y > p.y ? 1 : -1 });
        }
      }
    }
    crossings.sort((a, b) => a.x - b.x);
    const runs = [];
    let winding = 0;
    let start;
    for (const { x, direction } of crossings) {
      if (winding === 0) start = x;
      winding += direction;
      if (winding === 0) runs.push([start, x]);
    }
    return runs;
  }

  /** Width of the leftmost inked run along the horizontal line at height y. */
  firstStrokeWidth(y) {
    const [run] = this.runsAt(y);
    if (!run) throw new Error(`no ink at y=${y}`);
    return run[1] - run[0];
  }
}

/**
 * Pick the source weight and transform that turn a cramped monospace glyph into
 * a 1.5-cell one.
 *
 * Stretching horizontally also thickens the stems, so the outline is taken from
 * a lighter weight, chosen so the stretched stems match the reference letter at
 * the target weight.
 */
function designWideGlyph({ outlineAt, minWeight, glyph, reference, weight, slant, height, cell, newAdvance }) {
  if (reference === null) {
    const scale = newAdvance / cell;
    return { sourceWeight: weight, transform: { xx: scale, yx: (1 - scale) * slant, dx: 0 }, centre: null };
  }
  const ref = new Shape(outlineAt(weight, reference), slant);
  // Measured about a third of the way up: clear of crossbars, arches and the
  // joins at the bottom of v and w.
  const probe = height * 0.35;
  const refStem = ref.firstStrokeWidth(probe) * WIDE_STEM_BIAS;
  const refLsb = ref.xMin;
  const newWidth = newAdvance - refLsb - (cell - ref.xMax);

  let best;
  for (let sourceWeight = minWeight; sourceWeight <= weight; sourceWeight += 5) {
    const shape = new Shape(outlineAt(sourceWeight, glyph), slant);
    const scale = newWidth / (shape.xMax - shape.xMin);
    const error = Math.abs(shape.firstStrokeWidth(probe) * scale - refStem);
    if (!best || error < best.error) best = { error, sourceWeight, scale, shape };
  }
  const { sourceWeight, scale, shape } = best;
  // Upright x' = refLsb + scale * (x - xMin), then the slant is re-applied.
  const transform = { xx: scale, yx: (1 - scale) * slant, dx: refLsb - scale * shape.xMin };
  return { sourceWeight, transform, centre: refLsb + newWidth / 2 };
}

// ---------------------------------------------------------------------------
// glyf table

function encodeSimpleGlyph(contours) {
  const points = contours.flat();
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  const bounds = { xMin: Math.min(...xs), yMin: Math.min(...ys), xMax: Math.max(...xs), yMax: Math.max(...ys) };
  const bytes = new Uint8Array(10 + 2 * contours.length + 2 + 5 * points.length);
  const v = view(bytes);
  v.setInt16(0, contours.length);
  v.setInt16(2, bounds.xMin);
  v.setInt16(4, bounds.yMin);
  v.setInt16(6, bounds.xMax);
  v.setInt16(8, bounds.yMax);
  let offset = 10;
  let end = -1;
  for (const contour of contours) {
    end += contour.length;
    v.setUint16(offset, end);
    offset += 2;
  }
  offset += 2; // no instructions
  // One flag byte, then an int16 x delta and an int16 y delta per point.
  points.forEach((point, i) => {
    bytes[offset + i] = (point.on ? 0x01 : 0) | (i === 0 ? 0x40 /* contours may overlap */ : 0);
    v.setInt16(offset + points.length + 2 * i, point.x - (i ? points[i - 1].x : 0));
    v.setInt16(offset + 3 * points.length + 2 * i, point.y - (i ? points[i - 1].y : 0));
  });
  return { bytes, bounds, pointCount: points.length, contourCount: contours.length };
}

const isComposite = (glyph) => glyph.length > 0 && view(glyph).getInt16(0) < 0;

function glyphBounds(glyph) {
  const v = view(glyph);
  return { xMin: v.getInt16(2), yMin: v.getInt16(4), xMax: v.getInt16(6), yMax: v.getInt16(8) };
}

function parseComposite(glyph) {
  const v = view(glyph);
  const components = [];
  let offset = 10;
  let flags;
  do {
    flags = v.getUint16(offset);
    const component = { flags, glyph: v.getUint16(offset + 2) };
    offset += 4;
    if (!(flags & 0x2)) throw new Error("point-matched components are not supported");
    if (flags & 0x1) [component.x, component.y] = [v.getInt16(offset), v.getInt16(offset + 2)];
    else [component.x, component.y] = [v.getInt8(offset), v.getInt8(offset + 1)];
    offset += flags & 0x1 ? 4 : 2;
    const transformSize = flags & 0x8 ? 2 : flags & 0x40 ? 4 : flags & 0x80 ? 8 : 0;
    component.transform = glyph.slice(offset, offset + transformSize);
    offset += transformSize;
    components.push(component);
  } while (flags & 0x20);
  return components;
}

function encodeComposite(components, bounds) {
  const size = components.reduce((total, component) => total + 8 + component.transform.length, 10);
  const bytes = new Uint8Array(size);
  const v = view(bytes);
  v.setInt16(0, -1);
  v.setInt16(2, bounds.xMin);
  v.setInt16(4, bounds.yMin);
  v.setInt16(6, bounds.xMax);
  v.setInt16(8, bounds.yMax);
  let offset = 10;
  components.forEach((component, i) => {
    // Word-sized offsets, no instructions, "more components" on all but the last.
    const more = i < components.length - 1 ? 0x20 : 0;
    v.setUint16(offset, (component.flags & ~0x120) | 0x1 | more);
    v.setUint16(offset + 2, component.glyph);
    v.setInt16(offset + 4, component.x);
    v.setInt16(offset + 6, component.y);
    bytes.set(component.transform, offset + 8);
    offset += 8 + component.transform.length;
  });
  return bytes;
}

function readGlyphs(tables) {
  const loca = view(tables.get("loca"));
  const glyf = tables.get("glyf");
  const long = view(tables.get("head")).getInt16(50) === 1;
  const count = view(tables.get("maxp")).getUint16(4);
  const at = (i) => (long ? loca.getUint32(4 * i) : 2 * loca.getUint16(2 * i));
  return Array.from({ length: count }, (_, i) => glyf.subarray(at(i), at(i + 1)));
}

function writeGlyphs(tables, glyphs) {
  const offsets = [0];
  for (const glyph of glyphs) offsets.push(offsets.at(-1) + Math.ceil(glyph.length / 4) * 4);
  const glyf = new Uint8Array(offsets.at(-1));
  const loca = new Uint8Array(4 * offsets.length);
  glyphs.forEach((glyph, i) => glyf.set(glyph, offsets[i]));
  offsets.forEach((offset, i) => view(loca).setUint32(4 * i, offset));
  tables.set("glyf", glyf);
  tables.set("loca", loca);
  view(tables.get("head")).setInt16(50, 1);
}

// ---------------------------------------------------------------------------
// Horizontal metrics

function readMetrics(tables, glyphCount) {
  const hmtx = view(tables.get("hmtx"));
  const longCount = view(tables.get("hhea")).getUint16(34);
  return Array.from({ length: glyphCount }, (_, i) =>
    i < longCount
      ? { advance: hmtx.getUint16(4 * i), lsb: hmtx.getInt16(4 * i + 2) }
      : { advance: hmtx.getUint16(4 * (longCount - 1)), lsb: hmtx.getInt16(4 * longCount + 2 * (i - longCount)) },
  );
}

/** Write hmtx and the summary fields in hhea, head and OS/2 that depend on the glyphs. */
function writeMetrics(tables, metrics, glyphs) {
  const hmtx = new Uint8Array(4 * metrics.length);
  metrics.forEach(({ advance, lsb }, i) => {
    view(hmtx).setUint16(4 * i, advance);
    view(hmtx).setInt16(4 * i + 2, lsb);
  });
  tables.set("hmtx", hmtx);

  const inked = glyphs.map((glyph, i) => (glyph.length ? { ...glyphBounds(glyph), ...metrics[i] } : null)).filter(Boolean);
  const hhea = view(tables.get("hhea"));
  hhea.setUint16(10, Math.max(...metrics.map((m) => m.advance)));
  hhea.setInt16(12, Math.min(...inked.map((g) => g.lsb)));
  hhea.setInt16(14, Math.min(...inked.map((g) => g.advance - g.lsb - (g.xMax - g.xMin))));
  hhea.setInt16(16, Math.max(...inked.map((g) => g.lsb + g.xMax - g.xMin)));
  hhea.setUint16(34, metrics.length);

  const head = view(tables.get("head"));
  head.setInt16(36, Math.min(...inked.map((g) => g.xMin)));
  head.setInt16(38, Math.min(...inked.map((g) => g.yMin)));
  head.setInt16(40, Math.max(...inked.map((g) => g.xMax)));
  head.setInt16(42, Math.max(...inked.map((g) => g.yMax)));

  const advances = metrics.map((m) => m.advance).filter((advance) => advance > 0);
  view(tables.get("OS/2")).setInt16(2, Math.round(advances.reduce((a, b) => a + b, 0) / advances.length));
}

// ---------------------------------------------------------------------------
// Layout tables

/** Offsets of every subtable of the given lookup type, seeing through extension lookups. */
function layoutSubtables(table, lookupType, extensionType) {
  const v = view(table);
  const lookupList = v.getUint16(8);
  const found = new Set();
  for (let i = 0; i < v.getUint16(lookupList); i++) {
    const lookup = lookupList + v.getUint16(lookupList + 2 + 2 * i);
    for (let j = 0; j < v.getUint16(lookup + 4); j++) {
      let type = v.getUint16(lookup);
      let subtable = lookup + v.getUint16(lookup + 6 + 2 * j);
      if (type === extensionType) {
        type = v.getUint16(subtable + 2);
        subtable += v.getUint32(subtable + 4);
      }
      if (type === lookupType) found.add(subtable);
    }
  }
  return [...found];
}

function coverageGlyphs(v, offset) {
  const glyphs = [];
  const count = v.getUint16(offset + 2);
  for (let i = 0; i < count; i++) {
    if (v.getUint16(offset) === 1) glyphs.push(v.getUint16(offset + 4 + 2 * i));
    else for (let g = v.getUint16(offset + 4 + 6 * i); g <= v.getUint16(offset + 6 + 6 * i); g++) glyphs.push(g);
  }
  return glyphs;
}

/** Neutralise coding ligatures (www) built from glyphs that are no longer one cell wide. */
function disableLigatures(tables, changed, glyphName) {
  const gsub = tables.get("GSUB");
  const v = view(gsub);
  const isLigaturePart = (glyph) => glyphName(glyph) === "LIG" || glyphName(glyph).endsWith(".liga");
  for (const subtable of layoutSubtables(gsub, 1, 7)) {
    const covered = coverageGlyphs(v, subtable + v.getUint16(subtable + 2));
    if (v.getUint16(subtable) === 1) {
      const delta = v.getInt16(subtable + 4);
      const hits = covered.filter((glyph) => changed.has(glyph) && isLigaturePart((glyph + delta) & 0xffff));
      if (hits.length && hits.length < covered.length) throw new Error("cannot split a delta substitution");
      if (hits.length) v.setInt16(subtable + 4, 0);
    } else {
      covered.forEach((glyph, i) => {
        const substitute = subtable + 6 + 2 * i;
        if (changed.has(glyph) && isLigaturePart(v.getUint16(substitute))) v.setUint16(substitute, glyph);
      });
    }
  }
}

/** Move mark-attachment anchors along with the glyphs they belong to. */
function shiftAnchors(tables, shifts) {
  let gpos = tables.get("GPOS");
  for (const subtable of layoutSubtables(gpos, 4, 9)) {
    const v = view(gpos);
    const bases = coverageGlyphs(v, subtable + v.getUint16(subtable + 4));
    if (!bases.some((glyph) => shifts.has(glyph))) continue;
    // Anchor records are shared between glyphs, so they cannot be edited in
    // place: write a fresh base array at the end of the table instead.
    const classCount = v.getUint16(subtable + 6);
    const oldArray = subtable + v.getUint16(subtable + 10);
    const anchors = new Map();
    const header = 2 + 2 * bases.length * classCount;
    const slots = [];
    bases.forEach((glyph, i) => {
      for (let c = 0; c < classCount; c++) {
        const anchorOffset = v.getUint16(oldArray + 2 + 2 * (i * classCount + c));
        if (!anchorOffset) {
          slots.push(0);
          continue;
        }
        const x = v.getInt16(oldArray + anchorOffset + 2) + (shifts.get(glyph) ?? 0);
        const key = `${x},${v.getInt16(oldArray + anchorOffset + 4)}`;
        if (!anchors.has(key)) anchors.set(key, header + 6 * anchors.size);
        slots.push(anchors.get(key));
      }
    });
    const newArray = Math.ceil(gpos.length / 2) * 2;
    if (newArray - subtable > 0xffff || header + 6 * anchors.size > 0xffff) throw new Error("GPOS offset overflow");
    const grown = new Uint8Array(newArray + header + 6 * anchors.size);
    grown.set(gpos);
    const w = view(grown);
    w.setUint16(subtable + 10, newArray - subtable);
    w.setUint16(newArray, bases.length);
    slots.forEach((slot, i) => w.setUint16(newArray + 2 + 2 * i, slot));
    for (const [key, offset] of anchors) {
      const [x, y] = key.split(",").map(Number);
      w.setUint16(newArray + offset, 1);
      w.setInt16(newArray + offset + 2, x);
      w.setInt16(newArray + offset + 4, y);
    }
    gpos = grown;
  }
  tables.set("GPOS", gpos);
}

// ---------------------------------------------------------------------------
// Naming and style metadata

function nameTable(strings) {
  const ids = Object.keys(strings).map(Number).sort((a, b) => a - b);
  const encoded = ids.map((id) => Buffer.from(strings[id], "utf16le").swap16());
  const header = 6 + 12 * ids.length;
  const bytes = new Uint8Array(header + encoded.reduce((total, text) => total + text.length, 0));
  const v = view(bytes);
  v.setUint16(2, ids.length);
  v.setUint16(4, header);
  let offset = 0;
  ids.forEach((id, i) => {
    const record = 6 + 12 * i;
    v.setUint16(record, 3); // Windows
    v.setUint16(record + 2, 1); // Unicode BMP
    v.setUint16(record + 4, 0x409); // en-US
    v.setUint16(record + 6, id);
    v.setUint16(record + 8, encoded[i].length);
    v.setUint16(record + 10, offset);
    bytes.set(encoded[i], header + offset);
    offset += encoded[i].length;
  });
  return bytes;
}

function setNames(tables, upstreamFace, family, { style, weight, italic }) {
  const bold = weight >= 700;
  const psName = `${family.replaceAll(" ", "")}-${style.replaceAll(" ", "")}`;
  const strings = {};
  // Copyright, version, trademark, credits and licence carry over from upstream.
  for (const id of [0, 5, 7, 8, 9, 11, 12, 13, 14]) {
    const text = upstreamFace.getName(id, "en");
    if (text) strings[id] = text;
  }
  Object.assign(strings, {
    1: family,
    2: style,
    3: `${strings[5]};${psName}`,
    4: `${family} ${style}`.replace(/ Regular$/, ""),
    6: psName,
    10: "Semi-monospace modification of Cascadia Code: glyphs are 0.5, 1 or 1.5 cells wide.",
  });
  tables.set("name", nameTable(strings));

  const os2 = view(tables.get("OS/2"));
  os2.setUint16(4, weight);
  const selection = (os2.getUint16(62) & ~0b1100001) | (italic ? 1 : 0) | (bold ? 32 : 0) | (italic || bold ? 0 : 64);
  os2.setUint16(62, selection);
  os2.setUint8(34, bold ? 8 : 6); // panose weight
  // No longer monospaced: renderers must honour the per-glyph advances.
  os2.setUint8(35, 3); // panose proportion
  view(tables.get("post")).setUint32(12, 0); // isFixedPitch
  view(tables.get("head")).setUint16(44, (bold ? 1 : 0) | (italic ? 2 : 0));
}

// ---------------------------------------------------------------------------
// Ligatured font
//
// A ligature is one glyph standing for a pair of characters, half a cell
// narrower than the two apart. Every one is drawn by one of the rules described
// under "Rules" in README.md; a pair that no rule covers cannot be a ligature.

// Letters with a part sticking out to the left of their left stem: the left
// end of the crossbar...
const STICKS_OUT_LEFT = "ft";
// ...or to the right of their right stem: the tail at the foot of a, d and u.
// The others have nothing there, or only in the italic.
const STICKS_OUT_RIGHT = "adghjmnquHMN";
// Letters whose left side is a straight stem, some only once the serifs on its
// left are cut off (r).
const FLAT_LEFT = "bhkmnpru";
const SERIFS_LEFT = "r";
// Letters with nothing above the x-height.
const SHORT = "acegmnopqrsuvwxyz";
// Letters with nothing above the x-height on their left, or on their right.
const SHORT_LEFT = SHORT + "d";
const SHORT_RIGHT = SHORT + "bhk";
// Only the double quote: an apostrophe is half a cell wide already, so its
// ligatures would have to fit it into no room at all, and it does not fit.
const QUOTES = '"';
// "apostrophes": how close a quote mark may come to the letter it leans over,
// as a multiple of the thickness of a stem...
const QUOTE_GAP = 0.3;
// ...how close it may come to the edge of the ligature, in font units...
const QUOTE_EDGE = 20;
// ...and how much of its outer side bearing the letter must keep when it has
// to make room.
const QUOTE_LETTER_BEARING = 0.25;
// The closest two letters that must not touch may come, as a multiple of the gap
// between an "n" and the edge of its cell (letters normally sit two apart).
const LIGATURE_MIN_GAP = 0.5;
// "a then a 'flat' letter": the gap between the two stems, as a multiple of the
// thickness of a stem...
const A_STEM_GAP = 0.6;
// ...and how much of its outer side bearing each letter keeps.
const A_BEARING = 0.5;
// Narrowing a letter thins its stems but not its horizontal strokes. Taking the
// outline from a bolder weight gives the stems back but fattens the rest, so
// only this much of the lost thickness is made up for.
const A_STEM_KEPT = 0.25;
// "th", in font units (a cell is 1200): how far outwards the t and the h each
// move from where they would be at the edges of the ligature...
const TH_OUTWARD = 70;
// ...how much further left the stem of the t goes, under its crossbar...
const TH_STEM_LEFT = 160;
// ...and how far the crossbar and the tail reach to the right of that stem.
const TH_ARM = 275;
// "tt" and "ff", in font units: how far apart the two stems are (they would be
// about 390 apart with the letters at the edges of the ligature)...
const DOUBLE_STEMS_APART = 600;
// ...and how much is cut off the tail of the second t.
const TT_TAIL_SHORTER = 80;

/** Clip a polygon to the half-plane where inside(point) >= 0. */
function clip(polygon, inside) {
  const out = [];
  polygon.forEach((point, i) => {
    const previous = polygon.at(i - 1);
    const [d0, d1] = [inside(previous), inside(point)];
    if (d0 >= 0 !== d1 >= 0) {
      const t = d0 / (d0 - d1);
      out.push({ x: previous.x + t * (point.x - previous.x), y: previous.y + t * (point.y - previous.y) });
    }
    if (d1 >= 0) out.push(point);
  });
  return out;
}

/**
 * The edges { left, right }, in upright coordinates, of the stem on the given
 * side ("left" or "right") of a glyph. Measured over the middle of the
 * x-height, where stems run straight, clear of serifs and tails; heights where
 * something else (a crossbar, the join of a bowl) widens the stroke are ignored.
 * `shape` is the glyph as drawn in this style unless another is given.
 */
function stemOf(ctx, glyph, side, shape = ctx.shapeOf(glyph)) {
  const runs = [];
  for (let fraction = 0.4; fraction <= 0.7; fraction += 0.05) {
    const run = shape.runsAt(ctx.xHeight * fraction).at(side === "left" ? 0 : -1);
    if (run) runs.push(run);
  }
  if (!runs.length) throw new Error(`${ctx.font.glyphName(glyph)} has no stem`);
  const narrowest = Math.min(...runs.map(([from, to]) => to - from));
  const stem = runs.filter(([from, to]) => to - from <= 1.15 * narrowest);
  return { left: Math.min(...stem.map((run) => run[0])), right: Math.max(...stem.map((run) => run[1])) };
}

/**
 * Two of the same letter, a t or an f, sharing one crossbar. Both move outwards
 * by the same amount. The end of the first (`end`: "bottom" for the tail of a
 * t, "top" for the hook of an f) runs into the stem of the second; the same end
 * of the second is cut short by `shorter`.
 */
function doubled(ctx, glyph, width, { end, shorter = 0 }) {
  const advance = ctx.metrics[glyph].advance;
  const outline = ctx.contoursOf(glyph);
  const shape = ctx.shapeOf(glyph);
  const stem = stemOf(ctx, glyph, "left");
  const thickness = stem.right - stem.left;
  // The edges of the stem at any height: in the italic it leans a little more
  // than the font's slant.
  const [low, high] = [0.4, 0.6].map((fraction) => ({ y: ctx.xHeight * fraction, run: shape.runsAt(ctx.xHeight * fraction)[0] }));
  const lean = (high.run[0] - low.run[0]) / (high.y - low.y);
  const edge = (side, y) => low.run[side] + lean * (y - low.y);
  // The heights between which the crossbar sticks out to the left of the stem.
  const rows = [];
  for (let y = ctx.xHeight * 0.5; y <= ctx.xHeight * 1.1; y += 5) {
    const run = shape.runsAt(y)[0];
    if (run && run[0] < edge(0, y) - 0.3 * thickness) rows.push(y);
  }
  if (!rows.length) throw new Error("no crossbar");
  const bar = [rows[0] - 6, rows.at(-1) + 6];

  /** The letter cut down to the part where every one of `tests` (of a point, in upright coordinates) is positive. */
  const cut = (...tests) =>
    outline
      .map((contour) => tests.reduce((polygon, test) => clip(polygon, (point) => test({ x: point.x - point.y * ctx.slant, y: point.y })), flatten(contour)))
      .filter((polygon) => polygon.length >= 3)
      .map((polygon) => polygon.map((point) => ({ ...point, on: true })));
  // The letter is cut exactly at the top and bottom of the crossbar, and a
  // piece of bare stem covers the seams. It has to be wound the same way as
  // the letter, or the overlap would come out as a hole.
  const area = (contour) => contour.reduce((sum, p, i) => sum + p.x * contour[(i + 1) % contour.length].y - contour[(i + 1) % contour.length].x * p.y, 0);
  const winding = Math.sign(area(outline.reduce((a, b) => (Math.abs(area(a)) > Math.abs(area(b)) ? a : b))));
  const corners = [[0, bar[0] - 10], [0, bar[1] + 10], [1, bar[1] + 10], [1, bar[0] - 10]].map(([side, y]) => ({ x: edge(side, y) + y * ctx.slant, y, on: true }));
  const seam = Math.sign(area(corners)) === winding ? corners : corners.reverse();

  // Everything here is in the coordinates of a letter that has not moved.
  const shift = (DOUBLE_STEMS_APART - (advance - ctx.cell / 2 - thickness)) / 2;
  // The first one's end reaches half way into the second one's stem.
  const reach = stem.right + DOUBLE_STEMS_APART + thickness / 2;
  const above = (p) => p.y - bar[1];
  const below = (p) => bar[0] - p.y;
  const [ended, other] = end === "top" ? [above, below] : [below, above];
  const first = [
    seam,
    // The crossbar reaches no further left than it does on a letter on its own.
    ...cut((p) => p.y - bar[0], (p) => bar[1] - p.y, (p) => p.x - (shape.xMin + shift)),
    ...cut(ended, (p) => reach - p.x),
    ...cut(other),
  ];
  const second = [
    seam,
    ...cut((p) => p.y - bar[0], (p) => bar[1] - p.y, (p) => shape.xMax - shift - p.x),
    ...cut(ended, (p) => shape.xMax - shorter - p.x),
    ...cut(other),
  ];
  return [...moved(first, -shift), ...moved(second, width - advance + shift)];
}

/**
 * A glyph's contours with everything beyond the given lines chopped off:
 * `left` and `right` are upright x coordinates (so the cuts lean with an
 * italic), either may be omitted. With `except: [bottom, top]`, that band of
 * heights is left whole; `bottom` cuts away everything below that height. A
 * dot floating above the letter is never touched. `outline` is the glyph as
 * drawn in this style unless another is given.
 */
function chopped(ctx, glyph, { left, right, except, bottom, outline = ctx.contoursOf(glyph) }) {
  const { slant } = ctx;
  const bottomOf = (contour) => Math.min(...contour.map((point) => point.y));
  const bodyTop = Math.max(...outline.filter((contour) => bottomOf(contour) < ctx.xHeight / 2).flat().map((point) => point.y));
  const contours = [];
  const keep = (polygon) => polygon.length >= 3 && contours.push(polygon.map((point) => ({ ...point, on: true })));
  for (const contour of outline) {
    if (bottomOf(contour) > bodyTop) {
      contours.push(contour);
      continue;
    }
    let polygon = flatten(contour);
    // The pieces overlap rather than abut, which would leave hairline seams.
    if (except) keep(clip(clip(polygon, (point) => point.y - except[0]), (point) => except[1] - point.y));
    if (left !== undefined) polygon = clip(polygon, (point) => point.x - point.y * slant - left);
    if (right !== undefined) polygon = clip(polygon, (point) => right - (point.x - point.y * slant));
    if (bottom !== undefined) polygon = clip(polygon, (point) => point.y - bottom);
    keep(polygon);
  }
  return transformed(contours, { xx: 1, yx: 0, dx: 0 }); // rounded to the unit grid
}

const moved = (contours, dx) => transformed(contours, { xx: 1, yx: 0, dx });

/**
 * An "i" or "l" without its tail, with the stem's edges. Where the tail is cut
 * away the stem would end in a point (the outside of the curve into the tail is
 * still there, the inside is not), so the foot is replaced by a block that
 * carries the stem straight down to the baseline. Unless `serif` is set, what
 * sticks out to the left of the stem (the serif at the top) goes too, leaving
 * only the stem (and dot).
 */
function tailless(ctx, glyph, { serif = false } = {}) {
  const stem = stemOf(ctx, glyph, "left");
  // The block follows the stem's own edges, which in the italic lean a little
  // more than the font's slant.
  const [low, high] = [0.4, 0.7].map((fraction) => {
    const y = Math.round(ctx.xHeight * fraction);
    return { y, run: ctx.shapeOf(glyph).runsAt(y)[0] };
  });
  const lean = (high.run[0] - low.run[0]) / (high.y - low.y);
  const top = low.y + 20; // overlapping the stem above
  const corners = [
    [low.run[0] - lean * low.y, 0],
    [low.run[0] + lean * (top - low.y), top],
    [low.run[1] + lean * (top - low.y), top],
    [low.run[1] - lean * low.y, 0],
  ];
  const block = corners.map(([x, y]) => ({ x: Math.round(x + y * ctx.slant), y, on: true }));
  // Wound the same way as the stem, or the overlap would come out as a hole.
  const area = (contour) => contour.reduce((sum, p, i) => sum + p.x * contour[(i + 1) % contour.length].y - contour[(i + 1) % contour.length].x * p.y, 0);
  const outline = ctx.contoursOf(glyph).reduce((a, b) => (Math.abs(area(a)) > Math.abs(area(b)) ? a : b));
  if (Math.sign(area(block)) !== Math.sign(area(outline))) block.reverse();
  const contours = chopped(ctx, glyph, { left: serif ? undefined : stem.left, right: stem.right, bottom: low.y });
  return { ...stem, contours: [...contours, block] };
}

/** Where the outer edges of the stems of an "n" are in its cell (the bearings of a flat-sided letter), and how thick they are. */
function flatBearings(ctx) {
  const runs = ctx.shapeOf(ctx.glyphOf("n")).runsAt(ctx.xHeight / 2);
  return { left: runs[0][0], right: ctx.cell - runs.at(-1)[1], stem: runs[0][1] - runs[0][0] };
}

/**
 * The narrowest horizontal gap between two sets of contours, the first to the
 * left of the second. With `reach`, each height of the first is also compared
 * with the heights of the second up to that far above and below it, so that
 * shapes which pass just over or under each other count as close too.
 */
function gapBetween(ctx, leftContours, rightContours, reach = 0) {
  const [a, b] = [new Shape(leftContours, ctx.slant), new Shape(rightContours, ctx.slant)];
  const rows = [];
  for (let y = -600; y <= 1800; y += 10) rows.push([a.runsAt(y).at(-1)?.[1] ?? -Infinity, b.runsAt(y)[0]?.[0] ?? Infinity]);
  const span = Math.round(reach / 10);
  let gap = Infinity;
  rows.forEach(([right], i) => {
    for (const [, left] of rows.slice(Math.max(0, i - span), i + span + 1)) gap = Math.min(gap, left - right);
  });
  return gap;
}

/**
 * Two shapes placed at the outer edges of a ligature can end up too far apart
 * once serifs and tails are gone. Returns how far each has to move towards the
 * middle to close the gap to what a bare stem next to an "n" gets.
 */
function closeUp(ctx, left, right) {
  return Math.max(0, gapBetween(ctx, left, right) - (ctx.cell / 2 - flatBearings(ctx).stem)) / 2;
}

/**
 * The stem of an "i" or "l", moved by dx. An "l" keeps the serif at its top
 * left if there is room: clear of `before`, the contours to its left, or, as
 * the first letter, reaching no further left than an "l" normally does.
 */
function placedStem(ctx, glyph, char, dx, before) {
  if (char === "l") {
    const serifed = moved(tailless(ctx, glyph, { serif: true }).contours, dx);
    const fits = before
      ? gapBetween(ctx, before, serifed) >= LIGATURE_MIN_GAP * flatBearings(ctx).left
      : new Shape(serifed, ctx.slant).xMin >= ctx.shapeOf(glyph).xMin;
    if (fits) return serifed;
  }
  return moved(tailless(ctx, glyph).contours, dx);
}

/**
 * The rules, named after their headings in README.md and in the same order: a
 * pair is drawn by the first rule it falls under. `applies` says whether a pair
 * of characters does; `design` draws the pair's glyph, `width` units wide,
 * from the two characters' glyphs (or returns null if the letters would touch).
 */
const RULES = [
  {
    name: "apostrophes",
    applies: (first, second) => (QUOTES.includes(first) && SHORT_LEFT.includes(second)) || (SHORT_RIGHT.includes(first) && QUOTES.includes(second)),
    design(ctx, first, second, width, chars) {
      // Worked out with the quote mark on the left; the other way round is the
      // same thing mirrored (`side` is -1).
      const quoteFirst = QUOTES.includes(chars[0]);
      const [quote, letter] = (quoteFirst ? [first, second] : [second, first]).map(ctx.contoursOf);
      const [quoteShape, letterShape] = [new Shape(quote, ctx.slant), new Shape(letter, ctx.slant)];
      const clearance = QUOTE_GAP * flatBearings(ctx).stem;
      // Measured upright, the edges of an italic cell are where its slanted
      // sides cross the middle of the x-height.
      const lean = (ctx.slant * ctx.xHeight) / 2;
      // The letter starts where it would be at its edge of the ligature, the
      // quote mark as far out at the other edge as it may go...
      const letterDx = quoteFirst ? width - ctx.metrics[second].advance : 0;
      const quoteDx = quoteFirst ? QUOTE_EDGE - lean - quoteShape.xMin : width - QUOTE_EDGE - lean - quoteShape.xMax;
      const gap = quoteFirst
        ? gapBetween(ctx, moved(quote, quoteDx), moved(letter, letterDx), clearance)
        : gapBetween(ctx, moved(letter, letterDx), moved(quote, quoteDx), clearance);
      // ...and the quote mark then moves in over the letter as far as it can,
      // though no further in than it would normally sit.
      const natural = quoteFirst ? 0 : width - ctx.metrics[second].advance;
      const inward = Math.min(gap - clearance, Math.abs(natural - quoteDx));
      // If even at the edge it is too close, the letter moves out of its way,
      // into its side bearing.
      const outward = Math.max(0, -inward);
      // (The bearing of its body: an italic ascender may reach out of the cell.)
      const body = [];
      for (let y = 0; y <= ctx.xHeight; y += 20) body.push(...letterShape.runsAt(y).flat());
      const bearing = quoteFirst ? ctx.metrics[second].advance - lean - Math.max(...body) : Math.min(...body) + lean;
      if (outward > Math.max(0, (1 - QUOTE_LETTER_BEARING) * bearing)) return null;
      const side = quoteFirst ? 1 : -1;
      return [...moved(quote, quoteDx + side * Math.max(0, inward)), ...moved(letter, letterDx + side * outward)];
    },
  },
  {
    name: "double ll",
    applies: (first, second) => first === "l" && second === "l",
    design(ctx, first, second, width) {
      // Both stay where they would be at the outer edges. The left one keeps
      // the serif at its top and loses its tail; the right one loses the serif,
      // which would reach across to the left one, and keeps its tail.
      const right = chopped(ctx, second, { left: stemOf(ctx, second, "left").left });
      return [...tailless(ctx, first, { serif: true }).contours, ...moved(right, width - ctx.metrics[second].advance)];
    },
  },
  {
    name: "short letter, then l",
    applies: (first, second) => SHORT.includes(first) && second === "l",
    design(ctx, first, second, width) {
      // The short letter stays where it is. The "l" loses its tail and goes at
      // the far right, as close to the edge as the right stem of an "n" is to
      // the edge of its cell; the serif at its top reaches over the short letter.
      const bearings = flatBearings(ctx);
      const stem = tailless(ctx, second, { serif: true });
      const letter = moved(ctx.contoursOf(first), 0);
      const l = moved(stem.contours, width - bearings.right - stem.right);
      if (gapBetween(ctx, letter, l) < LIGATURE_MIN_GAP * bearings.left) return null;
      return [...letter, ...l];
    },
  },
  {
    name: "i or l, where-ever",
    applies: (first, second) => [first, second].some((char) => "il".includes(char)) && [first, second].every((char) => /^[a-zA-Z]$/.test(char)),
    design(ctx, first, second, width, chars) {
      // An "i" or "l" is reduced to its stem and goes at the outer edge of the
      // ligature, as close to it as the stem of an "n" is to the edge of its
      // cell. Any other letter stays where it would be at its edge, less what
      // sticks out beyond its stem on the side facing the stem.
      const bearings = flatBearings(ctx);
      const [leftIsStem, rightIsStem] = chars.map((char) => "il".includes(char));
      const leftStem = tailless(ctx, first);
      const rightStem = tailless(ctx, second);
      const leftDx = leftIsStem ? bearings.left - leftStem.left : 0;
      const rightDx = rightIsStem ? width - bearings.right - rightStem.right : width - ctx.metrics[second].advance;
      const left = leftIsStem
        ? leftStem.contours
        : STICKS_OUT_RIGHT.includes(chars[0])
          ? chopped(ctx, first, { right: stemOf(ctx, first, "right").right })
          : ctx.contoursOf(first);
      const right = rightIsStem
        ? rightStem.contours
        : STICKS_OUT_LEFT.includes(chars[1])
          ? chopped(ctx, second, { left: stemOf(ctx, second, "left").left })
          : ctx.contoursOf(second);
      if (gapBetween(ctx, moved(left, leftDx), moved(right, rightDx)) < LIGATURE_MIN_GAP * bearings.left) return null;
      // Too far apart, they are centred; an "l" then gets its serif back if there is room.
      const shift = closeUp(ctx, moved(left, leftDx), moved(right, rightDx));
      const placedLeft = leftIsStem ? placedStem(ctx, first, chars[0], leftDx + shift) : moved(left, leftDx + shift);
      const placedRight = rightIsStem ? placedStem(ctx, second, chars[1], rightDx - shift, placedLeft) : moved(right, rightDx - shift);
      return [...placedLeft, ...placedRight];
    },
  },
  {
    name: "tt",
    applies: (first, second) => first === "t" && second === "t",
    design: (ctx, first, second, width) => doubled(ctx, first, width, { end: "bottom", shorter: TT_TAIL_SHORTER }),
  },
  {
    name: "ff",
    applies: (first, second) => first === "f" && second === "f",
    design: (ctx, first, second, width) => doubled(ctx, first, width, { end: "top" }),
  },
  {
    name: "th",
    applies: (first, second) => first === "t" && second === "h",
    design(ctx, first, second, width) {
      const outline = ctx.contoursOf(first);
      const shape = ctx.shapeOf(first);
      const stem = stemOf(ctx, first, "left");
      // The edges of the stem at any height: in the italic it leans a little
      // more than the font's slant.
      const [low, high] = [0.4, 0.7].map((fraction) => ({ y: ctx.xHeight * fraction, run: shape.runsAt(ctx.xHeight * fraction)[0] }));
      const lean = (high.run[0] - low.run[0]) / (high.y - low.y);
      const edge = (side, y) => low.run[side] + lean * (y - low.y);
      // The heights between which the crossbar sticks out to the left of the stem.
      const rows = [];
      for (let y = 0; y <= ctx.xHeight * 1.2; y += 5) {
        const run = shape.runsAt(y)[0];
        if (run && run[0] < edge(0, y) - 0.3 * (stem.right - stem.left)) rows.push(y);
      }
      if (!rows.length) throw new Error("t has no crossbar");
      const bar = [rows[0] - 2, rows.at(-1) + 3];

      /** The t cut down to the part where every one of `tests` (of a point, in upright coordinates) is positive. */
      const cut = (...tests) =>
        outline
          .map((contour) => tests.reduce((polygon, test) => clip(polygon, (point) => test({ x: point.x - point.y * ctx.slant, y: point.y })), flatten(contour)))
          .filter((polygon) => polygon.length >= 3)
          .map((polygon) => polygon.map((point) => ({ ...point, on: true })));
      const split = ctx.xHeight * 0.4; // below the crossbar, where the stem is plain
      const t = [
        // The stem, from there up...
        ...cut((p) => p.y - (split - 10), (p) => p.x - (edge(0, p.y) - 1), (p) => edge(1, p.y) + 1 - p.x),
        // ...the crossbar, which stays put while the stem moves left under it,
        // cut off on the right as far from the stem as the tail...
        ...moved(cut((p) => p.y - bar[0], (p) => bar[1] - p.y, (p) => stem.right + TH_ARM - TH_STEM_LEFT - p.x), TH_STEM_LEFT),
        // ...and the foot with the tail cut short.
        ...cut((p) => split + 10 - p.y, (p) => stem.right + TH_ARM - p.x),
      ];
      return [...moved(t, -TH_OUTWARD - TH_STEM_LEFT), ...moved(ctx.contoursOf(second), width - ctx.metrics[second].advance + TH_OUTWARD)];
    },
  },
  {
    name: "a then a 'flat' letter",
    applies: (first, second) => first === "a" && (FLAT_LEFT + STICKS_OUT_LEFT).includes(second),
    design(ctx, first, second, width, chars) {
      const n = ctx.glyphOf("n");
      const stemAt = (weight) => new Shape(ctx.outlineAt(weight, n), ctx.slant).firstStrokeWidth(ctx.xHeight / 2);
      const stem = stemAt(ctx.weight);
      // Each letter moves outwards, into its side bearing; the stems that face
      // each other come close; what room is left decides how narrow the two get.
      const leftBearing = A_BEARING * ctx.shapeOf(first).xMin;
      const rightBearing = A_BEARING * (ctx.metrics[second].advance - ctx.shapeOf(second).xMax);
      const room = width - leftBearing - rightBearing - A_STEM_GAP * stem;

      /** The two letters taken from the given weight, cut flat where they face each other, and how narrow they must be to fit. */
      const fitted = (weight) => {
        // Letters that were redrawn for this font (m) only exist at its own weight.
        const outlineOf = (glyph) => (weight === ctx.weight || ctx.changed.has(glyph) ? ctx.contoursOf(glyph) : ctx.outlineAt(weight, glyph));
        const [a, letter] = [outlineOf(first), outlineOf(second)];
        const left = chopped(ctx, first, { outline: a, right: stemOf(ctx, first, "right", new Shape(a, ctx.slant)).right });
        // The serifs of an r and the left end of the crossbar of a t or f come off.
        const right = (SERIFS_LEFT + STICKS_OUT_LEFT).includes(chars[1])
          ? chopped(ctx, second, { outline: letter, left: stemOf(ctx, second, "left", new Shape(letter, ctx.slant)).left })
          : letter;
        const [leftShape, rightShape] = [new Shape(left, ctx.slant), new Shape(right, ctx.slant)];
        return { left, right, leftShape, rightShape, scale: room / (leftShape.xMax - leftShape.xMin + rightShape.xMax - rightShape.xMin) };
      };
      // Narrowing thins the stems, so the letters are taken from a slightly
      // bolder weight, which in turn changes how narrow they have to be.
      let weight = ctx.weight;
      for (let pass = 0; pass < 2; pass++) {
        const { scale } = fitted(weight);
        let best = Infinity;
        for (let candidate = ctx.weight; candidate <= 700; candidate += 10) {
          const error = Math.abs(stemAt(candidate) * scale - stem * (scale + (1 - scale) * A_STEM_KEPT));
          if (error < best) [best, weight] = [error, candidate];
        }
      }
      const { left, right, leftShape, rightShape, scale } = fitted(weight);
      // Upright x' = anchor' + scale * (x - anchor); the slant is kept.
      const narrowed = (contours, from, to) => transformed(contours, { xx: scale, yx: (1 - scale) * ctx.slant, dx: to - scale * from });
      return [...narrowed(left, leftShape.xMin, leftBearing), ...narrowed(right, rightShape.xMax, width - rightBearing)];
    },
  },
];

/**
 * Draw the glyph for a pair of characters set half a cell narrower than the two
 * apart: its contours, advance width and the name of the rule that made it, or
 * null if no rule can make the pair.
 */
function designLigature(ctx, pair) {
  const chars = [...pair];
  const [first, second] = chars.map((char) => {
    const glyph = ctx.glyphOf(char);
    if (glyph === undefined || !ctx.metrics[glyph].advance) throw new Error(`ligature "${pair}": no glyph for "${char}"`);
    return glyph;
  });
  const width = ctx.metrics[first].advance + ctx.metrics[second].advance - ctx.cell / 2;
  const rule = RULES.find((candidate) => candidate.applies(...chars));
  const contours = rule?.design(ctx, first, second, width, chars);
  return contours ? { rule: rule.name, width, contours } : null;
}

/** A GSUB table whose only job is to replace each pair of glyphs with its ligature. */
function ligatureGsub(ligatures) {
  // "rlig" (required ligatures) stays on even where ordinary ligatures are disabled.
  const byFirst = new Map();
  for (const ligature of ligatures) {
    if (!byFirst.has(ligature.first)) byFirst.set(ligature.first, []);
    byFirst.get(ligature.first).push(ligature);
  }
  const firsts = [...byFirst.keys()].sort((a, b) => a - b);

  const subtableHeader = 6 + 2 * firsts.length;
  const coverageSize = 4 + 2 * firsts.length;
  const words = [1 /* format */, subtableHeader /* coverage */, firsts.length];
  let offset = subtableHeader + coverageSize;
  for (const first of firsts) {
    words.push(offset);
    offset += 2 + 8 * byFirst.get(first).length;
  }
  words.push(1 /* coverage format */, firsts.length, ...firsts);
  for (const first of firsts) {
    const set = byFirst.get(first);
    words.push(set.length, ...set.map((_, i) => 2 + 2 * set.length + 6 * i));
    for (const ligature of set) words.push(ligature.glyph, 2 /* components */, ligature.second);
  }
  if (offset > 0xffff) throw new Error("too many ligatures for one lookup");

  const tag = (s) => [(s.charCodeAt(0) << 8) | s.charCodeAt(1), (s.charCodeAt(2) << 8) | s.charCodeAt(3)];
  const header = [
    ...[1, 0, 10, 36, 50], // version 1.0; offsets to the script, feature and lookup lists
    ...[2, ...tag("DFLT"), 14, ...tag("latn"), 14], // script list: both share one script table
    ...[4, 0, 0, 0xffff, 1, 0], // script -> default language system -> feature 0
    ...[1, ...tag("rlig"), 8, 0, 1, 0], // feature list: rlig -> lookup 0
    ...[1, 4, 4 /* ligature substitution */, 0, 1, 8], // lookup list: one lookup, one subtable
  ];
  const bytes = new Uint8Array(2 * (header.length + words.length));
  [...header, ...words].forEach((word, i) => view(bytes).setUint16(2 * i, word));
  return bytes;
}

// ---------------------------------------------------------------------------

/** Open one style: the static instance with the half and 1.5 cell glyphs applied. */
async function prepareStyle({ style, weight, italic }) {
  const upstream = readFileSync(join(UPSTREAM, italic ? "CascadiaCodeItalic.ttf" : "CascadiaCode.ttf"));
  const face = new hb.Face(new hb.Blob(upstream));
  const font = new hb.Font(face);
  const axis = face.getAxisInfos().wght;
  const outlineAt = (wght, glyph) => {
    font.setVariations([new hb.Variation("wght", wght)]);
    return outlineOf(font, glyph);
  };
  const glyphOf = (char) => font.nominalGlyph(char.codePointAt(0));

  const tables = readSfnt(await instantiate(upstream, weight));
  tables.delete("STAT");
  tables.delete("DSIG");
  // Unhinted: ask for smoothing at every size.
  tables.set("gasp", new Uint8Array([0, 1, 0, 1, 0xff, 0xff, 0, 0x0a]));

  const glyphs = readGlyphs(tables);
  const metrics = readMetrics(tables, glyphs.length);
  const os2 = view(tables.get("OS/2"));
  const slant = Math.tan((-view(tables.get("post")).getInt32(4) / 65536) * (Math.PI / 180));
  const cell = metrics[glyphOf("n")].advance;
  const narrow = new Set([...NARROW].map(glyphOf));
  const wide = new Map(Object.entries(WIDE).map(([char, ref]) => [glyphOf(char), { char, reference: ref && glyphOf(ref) }]));
  const changed = new Set([...narrow, ...wide.keys()]);
  const maxima = { points: 0, contours: 0 };

  const drawn = new Map();
  const setOutline = (glyph, contours, advance) => {
    drawn.set(glyph, contours);
    const encoded = encodeSimpleGlyph(contours);
    glyphs[glyph] = encoded.bytes;
    metrics[glyph] = { advance, lsb: encoded.bounds.xMin };
    maxima.points = Math.max(maxima.points, encoded.pointCount);
    maxima.contours = Math.max(maxima.contours, encoded.contourCount);
    return encoded;
  };

  // Composites built from the changed glyphs either follow them (accented
  // letters such as ẃ) or keep their one-cell shape (", Greek Μ, ...).
  const followers = new Map();
  glyphs.forEach((bytes, glyph) => {
    if (!isComposite(bytes)) return;
    const components = parseComposite(bytes);
    if (!components.some((component) => changed.has(component.glyph))) return;
    const [base, ...rest] = components;
    const marks = rest.length && rest.every((c) => face.getGlyphClass(c.glyph) === hb.GlyphClass.MARK && !c.transform.length);
    if (wide.has(base.glyph) && marks) followers.set(glyph, components);
    else setOutline(glyph, transformed(outlineAt(weight, glyph), { xx: 1, yx: 0, dx: 0 }), metrics[glyph].advance);
  });

  const shifts = new Map();
  for (const glyph of narrow) {
    // Keep the glyph's place relative to the cell centre, unless that would
    // push it out of the half cell.
    const contours = outlineAt(weight, glyph);
    const upright = new Shape(contours, slant);
    if (upright.xMax - upright.xMin > cell / 2) console.warn(`  warning: ${font.glyphName(glyph)} is wider than half a cell`);
    const shift = Math.round(Math.min(Math.max(-cell / 4, -upright.xMin), cell / 2 - upright.xMax));
    shifts.set(glyph, shift);
    setOutline(glyph, transformed(contours, { xx: 1, yx: 0, dx: shift }), cell / 2);
  }

  const wideAdvance = (cell * 3) / 2;
  const wideBounds = new Map();
  for (const [glyph, { char, reference }] of wide) {
    const height = char === char.toLowerCase() && char !== char.toUpperCase() ? os2.getInt16(86) : os2.getInt16(88);
    const old = new Shape(outlineAt(weight, glyph), slant);
    const design = designWideGlyph({
      outlineAt,
      minWeight: axis.min,
      glyph,
      reference,
      weight,
      slant,
      height,
      cell,
      newAdvance: wideAdvance,
    });
    const encoded = setOutline(glyph, transformed(outlineAt(design.sourceWeight, glyph), design.transform), wideAdvance);
    wideBounds.set(glyph, encoded.bounds);
    if (design.centre !== null) shifts.set(glyph, Math.round(design.centre - (old.xMin + old.xMax) / 2));
  }

  for (const [glyph, components] of followers) {
    const [base, ...marks] = components;
    const shift = shifts.get(base.glyph);
    shifts.set(glyph, shift);
    const bounds = { ...wideBounds.get(base.glyph) };
    for (const mark of marks) {
      mark.x += shift;
      const box = glyphBounds(glyphs[mark.glyph]);
      bounds.xMin = Math.min(bounds.xMin, box.xMin + mark.x);
      bounds.yMin = Math.min(bounds.yMin, box.yMin + mark.y);
      bounds.xMax = Math.max(bounds.xMax, box.xMax + mark.x);
      bounds.yMax = Math.max(bounds.yMax, box.yMax + mark.y);
    }
    glyphs[glyph] = encodeComposite(components, bounds);
    metrics[glyph] = { advance: wideAdvance, lsb: bounds.xMin };
  }

  const allowed = new Set([0, cell / 2, cell, wideAdvance]);
  const stray = metrics.flatMap((m, glyph) => (allowed.has(m.advance) ? [] : [font.glyphName(glyph)]));
  if (stray.length) throw new Error(`unexpected advance widths: ${stray.slice(0, 10)}`);

  shiftAnchors(tables, shifts);
  disableLigatures(tables, changed, (glyph) => font.glyphName(glyph));

  // Helpers for designing ligatures on top of this style.
  const cached = (make) => {
    const cache = new Map();
    return (glyph) => cache.get(glyph) ?? cache.set(glyph, make(glyph)).get(glyph);
  };
  // A glyph's outline as it is in this style: redrawn if it changed width.
  const contoursOf = (glyph) => drawn.get(glyph) ?? outlineAt(weight, glyph);
  const shapeOf = cached((glyph) => new Shape(contoursOf(glyph), slant));

  const xHeight = os2.getInt16(86);
  return { style, weight, italic, face, font, tables, glyphs, metrics, maxima, slant, cell, xHeight, changed, glyphOf, outlineAt, contoursOf, shapeOf };
}

/** Serialise a font from a prepared style's tables plus the given glyphs and metrics. */
function assemble(ctx, family, { glyphs, metrics, maxima, replace = {}, dir = DIST }) {
  const tables = new Map([...ctx.tables].map(([tag, bytes]) => [tag, bytes.slice()]));
  for (const [tag, bytes] of Object.entries(replace)) tables.set(tag, bytes);
  writeGlyphs(tables, glyphs);
  writeMetrics(tables, metrics, glyphs);
  const maxp = view(tables.get("maxp"));
  maxp.setUint16(4, glyphs.length);
  maxp.setUint16(6, Math.max(maxp.getUint16(6), maxima.points));
  maxp.setUint16(8, Math.max(maxp.getUint16(8), maxima.contours));
  setNames(tables, ctx.face, family, ctx);
  const path = join(dir, `${family.replaceAll(" ", "")}-${ctx.style.replaceAll(" ", "")}.ttf`);
  writeFileSync(path, writeSfnt(tables));
  return path;
}

/**
 * The font plus one glyph for each of `designs` ({ pair, width, contours }),
 * which replaces that pair of characters. Written to `dir` under the name `family`.
 */
function assembleWithLigatures(ctx, family, designs, dir) {
  const glyphs = [...ctx.glyphs];
  const metrics = [...ctx.metrics];
  const maxima = { ...ctx.maxima };
  const ligatures = designs.map((design) => {
    const encoded = encodeSimpleGlyph(design.contours);
    glyphs.push(encoded.bytes);
    metrics.push({ advance: design.width, lsb: encoded.bounds.xMin });
    maxima.points = Math.max(maxima.points, encoded.pointCount);
    maxima.contours = Math.max(maxima.contours, encoded.contourCount);
    const [first, second] = [...design.pair].map(ctx.glyphOf);
    return { first, second, glyph: glyphs.length - 1 };
  });
  // The new glyphs have no names: switch to a post table without glyph names.
  const post = ctx.tables.get("post").slice(0, 32);
  view(post).setUint32(0, 0x00030000);
  return assemble(ctx, family, { glyphs, metrics, maxima, dir, replace: { GSUB: ligatureGsub(ligatures), post } });
}

/** The ligatured companion: the same font plus one glyph per pair in ligatures.json. */
function assembleLigatured(ctx, pairs) {
  const designs = pairs.map((pair) => {
    const design = designLigature(ctx, pair);
    if (!design) throw new Error(`ligature "${pair}" cannot be made by any of the rules in README.md (${ctx.style})`);
    return { pair, ...design };
  });
  return assembleWithLigatures(ctx, LIGATURED_FAMILY, designs);
}

/** Record every character of this style whose width is not one cell: code point -> cells. */
function collectWidths(ctx, widths) {
  for (const codePoint of ctx.face.collectUnicodes()) {
    const cells = ctx.metrics[ctx.font.nominalGlyph(codePoint)].advance / ctx.cell;
    // The library measures text without knowing the style, so they must agree.
    if ((widths.get(codePoint) ?? cells) !== cells) throw new Error(`U+${codePoint.toString(16)} differs between styles`);
    if (cells !== 1) widths.set(codePoint, cells);
  }
}

async function main() {
  await fetchUpstream();
  mkdirSync(DIST, { recursive: true });
  copyFileSync(join(UPSTREAM, "OFL.txt"), join(DIST, "OFL.txt"));
  const pairs = JSON.parse(readFileSync(LIGATURES, "utf8"));
  const paths = [];
  const widths = new Map();
  for (const style of STYLES) {
    const ctx = await prepareStyle(style);
    collectWidths(ctx, widths);
    for (const path of [assemble(ctx, FAMILY, ctx), assembleLigatured(ctx, pairs)]) {
      paths.push(path);
      console.log(relative(ROOT, path));
    }
  }
  // { cells: [code points] } for everything that is not one cell wide.
  const byCells = {};
  for (const [codePoint, cells] of [...widths].sort((a, b) => a[0] - b[0])) (byCells[cells] ??= []).push(codePoint);
  writeFileSync(WIDTHS, JSON.stringify(byCells) + "\n");
  console.log(relative(ROOT, WIDTHS));

  if (process.argv.includes("--install")) {
    const target = join(homedir(), ".local/share/fonts", PS_FAMILY);
    mkdirSync(target, { recursive: true });
    for (const path of paths) copyFileSync(path, join(target, path.split("/").pop()));
    Bun.spawnSync(["fc-cache", "-f", target]);
    console.log(`Installed to ${target}`);
  }
}

export { STYLES, designLigature, prepareStyle };

if (import.meta.main) await main();
