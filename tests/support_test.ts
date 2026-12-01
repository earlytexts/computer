/**
 * The in-memory test infrastructure (the corpus FS in corpus.ts) stands in for
 * the real filesystem, so it must honour the same "absent → null" contract the
 * production adapters do. This tiny check pins that contract directly, since
 * the behavioural suites only ever read files that exist.
 */

import { assertEquals } from "@std/assert";
import { memoryCorpus } from "./corpus.ts";

Deno.test("the in-memory corpus FS returns null for a file it does not have", async () => {
  const fs = memoryCorpus({ "/corpus/authors/a.mit": "# a\n" });
  assertEquals(await fs.readFile("/corpus/authors/missing.mit"), null);
});
