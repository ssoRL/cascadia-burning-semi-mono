#!/usr/bin/env bun
// Build the library: bundle src/ (with ligatures.json and the character widths
// inlined) into lib/index.js, alongside its type declarations.

import { rmSync } from "node:fs";
import { join } from "node:path";
import { $ } from "bun";

const ROOT = import.meta.dir;
const LIB = join(ROOT, "lib");

rmSync(LIB, { recursive: true, force: true });
const result = await Bun.build({ entrypoints: [join(ROOT, "src/index.ts")], outdir: LIB, format: "esm" });
if (!result.success) throw new AggregateError(result.logs, "bundling failed");
// tsc only type-checks and writes the declarations (see tsconfig.json).
await $`bun x tsc -p ${ROOT}`;
console.log("lib/index.js\nlib/index.d.ts");
