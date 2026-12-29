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
   approach and condensing ("smooshing") letters on our own initiative were
   rejected. Letters are only narrowed where a rule asks for it in words (so
   far "a then a 'flat' letter").
3. Add the pairs the rule yields to `ligatures.json` (order = desirability;
   doubles first, then README rule order). The build throws if a listed pair
   cannot be made by a rule in every style.
4. Run `bun run example`, look at the result, and report: how each rule was
   interpreted, which pairs did not fit and why, and the lines still over 75.
   The user then writes more rules.

If the user says they did not like how a rule turned out, remove its code and
pairs. Rules removed so far: "f then a short letter", an early "th", "a t beside a
short letter" (raised crossbar; it read as a small capital T), "T, then a
short letter", "t followed by a lowercase letter" (the t and the other letter
narrowed to fit: did not look good), and an early pair of ff and tt doubles. The two
flat-letter rules for i and l were folded into "i or l, where-ever".

The current "th" rule was chosen by the user from 80 rendered variants (a
throwaway page of one-ligature fonts, since deleted), and its README text was
written on request to describe the pick. For a pair the user really wants,
offering such a page of numbered variants works well. Its three distances
(`TH_OUTWARD`, `TH_STEM_LEFT`, `TH_ARM`) are the chosen variant's, not derived.
"tt" and "ff" were chosen the same way (60 variants each, two rounds); both are
drawn by `doubled`, with `DOUBLE_STEMS_APART` and `TT_TAIL_SHORTER` as picked.

Standing preferences from the user:

- An "l" keeps the serif at its top left whenever there is room (in "ll" the
  README says which l keeps what).
- An i or l that loses its tail gets a squared-off foot, never a point.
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
- `tailless`, `placedStem`: an i or l as a stem with a filled foot;
  `placedStem` keeps the l's top-left serif if it fits. Italic stems lean
  more than the font's slant, so the foot follows the stem's own edges.
- `flatBearings`: the side bearings and stem width of "n", the reference for
  spacing. `gapBetween`: narrowest horizontal gap between two shapes (row by
  row; pass `reach` to also catch shapes passing just over or under each
  other, as the quote marks do).
  `closeUp`: centres a pair whose letters would sit too far apart.
- `stemOf` and `chopped` take an optional shape / `outline`, for letters
  drawn from another weight with `ctx.outlineAt(weight, glyph)` (narrowed
  letters use a slightly bolder one; full stem compensation looked bold).
- Letter sets (`STICKS_OUT_LEFT`, `STICKS_OUT_RIGHT`, `FLAT_LEFT`, `SHORT`)
  and the spacing constants are above the helpers.
- `ctx.contoursOf(glyph)` gives a glyph as drawn in this style (m and w are
  redrawn wide); `ctx.shapeOf(glyph)` the measurable `Shape`.

The "apostrophes" rule only makes pairs with the double quote. The apostrophe
is half a cell already (`NARROW`), so its ligature would be exactly as wide as
the letter alone, and it does not fit over any letter; the user has been told.
In the italic, measure cell edges upright at mid x-height (see that rule).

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
- Do not edit README.md unless asked; it is the user's spec.
