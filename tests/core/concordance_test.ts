/**
 * computer.concordance — one keyword-in-context line per occurrence, with a
 * context window and a choice of sort order.
 */

import { assert, assertEquals } from "@std/assert";
import { openTestComputer, testComputer } from "../helpers.ts";
import { sortCorpus } from "../corpus.ts";

Deno.test("concordance returns one keyword-in-context line per occurrence", async () => {
  const computer = await testComputer();
  const conc = await computer.concordance({
    q: "liberty",
    window: 3,
    editions: "all",
  });
  assertEquals(conc.window, 3);
  assertEquals(conc.sort, "position"); // default order
  assert(conc.total > 0);
  assertEquals(conc.lines.length, conc.total);
  for (const line of conc.lines) {
    assert(/liberty/i.test(line.keyword));
    assertEquals(typeof line.left, "string");
    assertEquals(typeof line.right, "string");
  }
});

Deno.test("the sort order is honoured", async () => {
  const computer = await testComputer();
  const byPosition = await computer.concordance({
    q: "liberty",
    editions: "all",
  });
  const byLeft = await computer.concordance({
    q: "liberty",
    sort: "left",
    editions: "all",
  });
  assertEquals(byLeft.sort, "left");
  assertEquals(byLeft.total, byPosition.total);
});

Deno.test("an empty query has no lines", async () => {
  const computer = await testComputer();
  assertEquals((await computer.concordance({ q: "" })).total, 0);
});

Deno.test("a context sort orders by every context word, then position, page by page", async () => {
  const { computer } = await openTestComputer(sortCorpus());
  const order = async (version: "edited" | "original") => {
    const lines = [];
    for (let page = 1; page <= 4; page++) {
      const result = await computer.concordance({
        q: "of",
        sort: "right",
        window: 5,
        perPage: 1,
        page,
        version,
      });
      assertEquals(result.pages, 4);
      lines.push(...result.lines.map((line) => line.right));
    }
    return lines;
  };
  // The three "the same kind" lines tie on their nearest three words; the
  // fourth decides, then the fifth, where the block's end (no word) sorts
  // before any word.
  assertEquals(await order("edited"), [
    "ardour much",
    "the same kind alpha",
    "the same kind alpha. Of",
    "the same kind zeta. Of",
  ]);
  // The original text reads "zeal", which sorts last.
  assertEquals(await order("original"), [
    "the same kind alpha",
    "the same kind alpha. Of",
    "the same kind zeta. Of",
    "zeal much",
  ]);
  // A page past the end is empty.
  const beyond = await computer.concordance({
    q: "of",
    sort: "left",
    perPage: 1,
    page: 9,
  });
  assertEquals(beyond.lines, []);
});
