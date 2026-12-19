# Cascadia Burning Semi-Mono

This is a "semi-mono" font, that is mostly mono-spaced, but with enough wiggle
room to allow compressing lines down to matching line lengths, even if they
don't exactly match.

There are some characters that take up 1.5 spaces (see these in `build.js`),
that will always take up that extra space, but there are also certain pairs
of characters that can be compressed to together take up 1.5 spaces through
the use of a second `cascadia-burning-ligatured` font.

## Library

A user library can make this work by applying the standard font to a document,
and the ligatured font to specified letter pairs until all of the lines are
the desired equal lengths.

In the JS library, there are 2 functions for doing this:
```js
getMinLength(lines: string[]): number
```
This will take a list of strings and find the shortest one using the fully non-
ligatured font. And:
```js
compressTo(line: string, length: number, seed: number): number[]
```
That will find how to compress a line down to length giving you the indexes of
the characters that should be ligatured together to achieve this. `length` should
be a multiple of 0.5, `seed` is an integer used to break ties in determining
which ligature to use (line number is a good option for this).

## Ligatures

The ligatures this can support are enumerated in `ligatures.json`. This lists
all available ligatures in order of how desirable they are to apply. Thus the
`compressTo` function takes them in order and marks that as a place to apply
a ligature. If there are multiple examples of the same text pattern, use the
seed to decide which to apply first. For example, if there are 4 of the same,
take the `seed%4`th first, then the `seed%3`rd of the remaining, etc. This will
ensure that the font compression doesn't favor either side more.

### Rules

What follows here are a series of rules or how to create ligatured pairs.

#### double ll, ff, tt

The 'l's lose their swooshes. The left t and f lose a bit of their swoosh so
that they maintain a bit of separation, but otherwise the crossbas meet.

#### i or l then flat left letter

when an i or l comes before a letter that is flat on the left such as n, r, h,
b, etc., shift the i or l over to right next to it and cut away anything that
sticks out to the side (the tails on the i, the swooshes on the l) so that it
can be all the way on the left of the ligature and not mess up the kerning too
bad.

In addition, letters such as t and f that are flat but for a protruding bit
can have that chopped off to make them flat.

#### short letter, then l

Cut off the 'l's tail and shift them as close as needed. The top of the l can
be above the other char, but they shouldn't touch.

#### Flat right letter, then i or l

letters that are flat on the right such as h, m, d, etc can be pushed together
with i or l to the right, similar to the above rule. In addition, letter like a
that have only a aesthetic tail preventing them from being flat can have that
tail chopped off for the same.

#### T, then a short letter

Slide the letter over to be under the T

#### a t beside a short letter

move the cross bar up enough to go over the short letter and chop the 't's tail.
Then move the stem over to roughly the center of the crossbar. Finally, move
the short letter under the 't's crossbar. Can happen from either side.