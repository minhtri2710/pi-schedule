import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

// durable-runtime.ts, session-lock.ts and session-store.ts install standalone with each package, so no shared module
// can hold them: every package that needs one carries a byte-identical copy, and this test is the link that keeps them
// so. Edit one copy, then propagate the same edit to the others, or this fails. A standalone checkout has no siblings
// and passes.
test("shared durable-runtime files are byte-identical across sibling packages", () => {
  const here = import.meta.dirname;
  for (const file of ["durable-runtime.ts", "session-lock.ts", "session-store.ts"]) {
    const mine = join(here, file);
    if (!existsSync(mine)) continue;
    for (const sibling of readdirSync(join(here, ".."))) {
      const theirs = join(here, "..", sibling, file);
      if (theirs === mine || !existsSync(theirs)) continue;
      assert.equal(readFileSync(theirs, "utf8"), readFileSync(mine, "utf8"), `${file} drifted between ${sibling} and this package; copy the newer edit to both`);
    }
  }
});
