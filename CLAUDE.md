# Cascadia Burning

A personal "semi-mono" font derived from Cascadia Code, plus a small JS library
and an example page. README.md is the spec: read it first, every session.

## What exists

- `build.js` (bun) builds the fonts into `dist/`, Regular and Italic only:
  - `CascadiaBurning-*.ttf`: every glyph is 0.5, 1 or 1.5 cells wide
    (`NARROW`, `WIDE` at the top of the file). This part is settled.
  - `CascadiaBurningLigatured-*.ttf`: the same font plus one glyph per pair in
    `ligatures.json`, half a cell narrower than the two characters apart,
    substituted through `rlig`.
  - `src/widths.json` (generated): characters that are not one cell wide.
- `src/index.ts` is the library (`getMinLength`, `compressTo`);
  `build-lib.js` compiles it to `lib/`.
- `example/build.js` writes `example/dist/index.html`: README.md with every
  line compressed towards 75 cells. White background is exactly 75 cells wide,
  so text on the grey is too long. It exits 1 and lists the lines it could not
  get to 75.

Commands: `bun run build` (fonts), `bun run build:lib`, `bun run example`
(all three, then the page). `bun build.js --install` copies the fonts to
`~/.local/share/fonts`.

Upstream Cascadia Code is downloaded once into `upstream/`. It is OFL with the
reserved name "Cascadia Code", so the family name must stay different.

## The ligature workflow

The goal is every README line at 75 cells in `bun run example`. The user is
working towards it deliberately, one rule at a time:

1. The user adds or edits a rule under "### Rules" in README.md.
2. Implement exactly that rule as an entry in `RULES` in `build.js`, named
   after its README heading and in README order (the first matching rule draws
   a pair). Do not invent ligatures no rule describes; an earlier automatic
   approach and any condensing ("smooshing") of letters were rejected.
3. Add the pairs the rule yields to `ligatures.json` (order = desirability;
   doubles first, then README rule order). The build throws if a listed pair
   cannot be made by a rule in every style.
4. Run `bun run example`, look at the result, and report: how each rule was
   interpreted, which pairs did not fit and why, and the lines still over 75.
   The user then writes more rules.

If the user says they did not like how a rule turned out, remove its code and
pairs. Rules removed so far: "f then a short letter" and "th".

Standing preferences from the user:

- An "l" keeps the serif at its top left whenever there is room.
- Bold was dropped so that ligatures only have to work in Regular and Italic.
- If something is unclear or does not fit, stop and say so rather than bend a
  rule. Where a rule needed a judgement call (which letters count as "flat",
  minimum gaps, centring a pair), say what was chosen.

## How the rule code works

Everything is in the "Ligatured font" section of `build.js`. Coordinates are
font units, cell = 1200. Helpers work in "upright" coordinates (x - y * slant)
so the same code serves the italic.

- `stemOf(ctx, glyph, side)`: edges of a glyph's left or right stem.
- `chopped(ctx, glyph, { left, right, except })`: cut away everything beyond
  those lines (optionally sparing a band of heights). Output is flattened
  polygons; pieces overlap on purpose, abutting pieces leave hairline seams.
- `bareStem`, `placedStem`: an i or l as a stem; `placedStem` keeps the l's
  top-left serif if it fits.
- `flatBearings`: the side bearings and stem width of "n", the reference for
  spacing. `gapBetween`: narrowest horizontal gap between two shapes.
  `closeUp`: centres a pair whose letters would sit too far apart.
- Letter sets (`FLAT_LEFT`, `FLAT_RIGHT`, `SHORT`, ...) and the spacing limits
  (`LIGATURE_MIN_GAP`, ...) are constants above the helpers.
- `ctx.contoursOf(glyph)` gives a glyph as drawn in this style (m and w are
  redrawn wide); `ctx.shapeOf(glyph)` the measurable `Shape`.

Glyph anatomy worth knowing: the l's top serif is a separate contour; i and j
have a dot contour that must not be clipped; Cascadia's r has serifs on the
left; in the italic, i, l, a, d, u are cursive with curved tails.

## Checking results

- Render with headless Chrome, for example
  `google-chrome --headless --disable-gpu --screenshot=out.png --window-size=1800,300 file:///path/page.html`,
  using a small HTML page that loads the TTFs with `@font-face`. Keep such
  scratch files out of the repo.
- Look at letters at 100px or more before judging a shape. At text sizes the
  screenshots are misleading (a clean stem can look as if it has a serif).
- To check shaping or outlines without a browser, load the built TTF with
  `harfbuzzjs` (script must live inside the repo for the import to resolve).
- If the README looks unchanged after the user says they edited it, it is
  probably unsaved in their editor: ask.

## Conventions

- bun and plain JS for build scripts (no Python). TypeScript only in `src/`.
- Do not commit; the user reviews the working tree and commits.
- Do not edit README.md; it is the user's spec.
