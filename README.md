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
the characters that should be ligatured together to achieve this. The `length`
should be a multiple of 0.5, while `seed` is an integer used to break ties in
determining which ligature to use (line number is a good option for this).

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

#### apostrophes

a ' or " before a letter with a short left (like e or d) or after a letter with
a sort right (like e or b) should move over to be slightly over it and take up
less space.

#### double ll

The right l loses its swoosh, and the left loses its tail. When an 'l' loses
its tail, it should be filled so the vertical stem doesn't end with a point.

#### short letter, then l

Cut off the 'l's tail and shift them as close as needed. The top of the l can
be above the other char, but they shouldn't touch.

#### i or l, where-ever

'i' and 'l' can be pushed up against the letter beside them. Remove any part
of that letter that sticks out (like the tail of 'a' or the left crossbars of
't' and 'f') and also the swooshes of the 'l's and the tails of the 'i's

#### tt

The two 't's move apart by the same amount, until their stems are a little
under three stem widths apart. One crossbar runs through both; its outer ends
are cut back so that they reach no further out than they would normally. The
tail of the first 't' runs into the stem of the second. The tail of the second
is cut a little short.

#### ff

Like 'tt': the two 'f's move apart by the same amount, one crossbar runs
through both, and its outer ends are cut back. The hook at the top of the
first 'f' runs into the stem of the second. The second 'f' keeps its whole
hook.

#### th

The 't' goes as far left as it can: the left end of its crossbar sits at the
edge of the ligature, and the stem moves left under it until only about half
a stem's width of crossbar is left sticking out on that side. The right side
of the crossbar and the tail are both cut short, to a bit more than a stem's
width past the stem, and move left with it. The 'h' is untouched but shifts a
little to the right. The two don't touch.

#### a then a 'flat' letter

When an a is followed by a letter than is flat on the left side, or, like 'r'
can be made flat by cutting of its left tail, cut off the a's tail and make it
closer to the letter on its right and make both a little narrower and shift them
outwards so that kerning remains reasonable with the letters around them.

t and f can have their left protruding cross bars chopped off to make them flat
for this rule too.
