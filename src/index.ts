import ligatures from "../ligatures.json";
import widths from "./widths.json";

/** Width in cells of every character that is not exactly one cell wide. */
const WIDTHS = new Map<number, number>();
for (const [cells, codePoints] of Object.entries(widths)) {
  for (const codePoint of codePoints) WIDTHS.set(codePoint, Number(cells));
}

/** Each ligature is half a cell narrower than its two characters apart. */
const SAVING = 0.5;

/** The width of a line in cells, set in the plain (non-ligatured) font. */
function lengthOf(line: string): number {
  let length = 0;
  for (const char of line) length += WIDTHS.get(char.codePointAt(0)!) ?? 1;
  return length;
}

/** The length in cells of the shortest of `lines`, set in the plain (non-ligatured) font. */
export function getMinLength(lines: string[]): number {
  return lines.length ? Math.min(...lines.map(lengthOf)) : 0;
}

/**
 * Work out how to compress `line` down to `length` cells.
 *
 * Returns the index of the first character of each pair that should be set in
 * the ligatured font, in ascending order: none if the line is already short
 * enough. `length` must be a multiple of 0.5. `seed` is an integer that decides
 * which occurrence goes first when a ligature appears several times in the
 * line; the line number is a good choice.
 *
 * Throws a RangeError if the line does not contain enough ligatures.
 */
export function compressTo(line: string, length: number, seed: number): number[] {
  const needed = (lengthOf(line) - length) / SAVING;
  if (needed <= 0) return [];
  if (!Number.isInteger(needed)) throw new RangeError(`length must be a multiple of ${SAVING}`);
  if (!Number.isInteger(seed)) throw new RangeError("seed must be an integer");

  const taken = new Array<boolean>(line.length).fill(false);
  const indexes: number[] = [];
  // Most desirable ligature first.
  for (const ligature of ligatures) {
    for (;;) {
      const free: number[] = [];
      for (let i = line.indexOf(ligature); i !== -1; i = line.indexOf(ligature, i + 1)) {
        if (!taken[i] && !taken[i + 1]) free.push(i);
      }
      if (!free.length) break;
      // Of n remaining occurrences take the (seed % n)th, so that no part of
      // the line is favoured.
      const index = free[((seed % free.length) + free.length) % free.length]!;
      taken[index] = taken[index + 1] = true;
      indexes.push(index);
      if (indexes.length === needed) return indexes.sort((a, b) => a - b);
    }
  }
  const reached = length + (needed - indexes.length) * SAVING;
  throw new RangeError(`not enough ligatures to compress to ${length}: can only reach ${reached}`);
}
