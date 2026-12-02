/**
 * computer.keywords — keyness: the words a target subcorpus uses more than the
 * rest of the corpus, scored by log-likelihood (G²) and a log-ratio effect size.
 */

import { assert, assertEquals } from "@std/assert";
import { fold } from "@earlytexts/corpus/wire";
import { openTestComputer, testComputer } from "../helpers.ts";
import { exemptCorpus } from "../corpus.ts";

Deno.test("surfaces a target work's distinctive vocabulary", async () => {
  const computer = await testComputer();
  // The canonical Test Work (1760) is the only canonical edition with "liberty"
  // (its Section 2); the rest of test's canonical editions never use it.
  const response = await computer.keywords({
    author: "test",
    work: "tw",
    min: 1,
  });
  assertEquals(response.by, "lemma");
  assertEquals(response.version, "edited");
  assertEquals(response.author, "test");
  assertEquals(response.work, "tw");
  assert(response.targetTokens > 0);
  assert(response.referenceTokens > 0);
  assertEquals(response.total, response.results.length);

  const liberty = response.results.find((r) => r.term === "liberty");
  assert(liberty !== undefined, "expected 'liberty' among the keywords");
  assert(liberty.target >= 2);
  assertEquals(liberty.reference, 0);
  // Over-represented terms only, ranked by log-likelihood descending.
  for (const r of response.results) assert(r.logRatio > 0);
  for (let i = 1; i < response.results.length; i++) {
    assert(
      response.results[i - 1].logLikelihood >=
        response.results[i].logLikelihood,
    );
  }
});

Deno.test("the reference excludes the target (a term in both is not unique)", async () => {
  const computer = await testComputer();
  const response = await computer.keywords({
    author: "test",
    work: "tw",
    min: 1,
  });
  // "second paragraph, identical in every edition" sits in tw; "philosophy"
  // belongs to the Solitary Treatise (the reference) — it must never appear as a
  // keyword of tw, and any returned term must out-rate the reference.
  assert(response.results.every((r) => r.term !== "philosophy"));
  for (const r of response.results) {
    const targetRate = r.target / response.targetTokens;
    const refRate = r.reference / response.referenceTokens;
    assert(targetRate > refRate);
  }
});

Deno.test("a collection target includes its borrowed text", async () => {
  const computer = await testComputer();
  // "avarice" reaches comp only through the borrowed tw/1750; no canonical
  // edition outside the collection uses it, so it must surface as a keyword of
  // comp with zero reference occurrences.
  const response = await computer.keywords({
    author: "test",
    work: "comp",
    min: 1,
  });
  const avarice = response.results.find((r) => r.term === "avarice");
  assert(avarice !== undefined, "expected 'avarice' among comp's keywords");
  assertEquals(avarice.reference, 0);
});

Deno.test("the min threshold filters out rare terms", async () => {
  const computer = await testComputer();
  const low = await computer.keywords({ author: "test", work: "tw", min: 1 });
  const high = await computer.keywords({ author: "test", work: "tw", min: 2 });
  assert(high.results.length <= low.results.length);
  for (const r of high.results) assert(r.target >= 2);
});

Deno.test("by=exact keeps spellings apart that lemma unites", async () => {
  const computer = await testComputer();
  const byExact = await computer.keywords({
    author: "test",
    work: "tw",
    by: "exact",
    min: 1,
  });
  assertEquals(byExact.by, "exact");
  // Exact terms are folded surfaces as printed (case-folded, except the
  // pronoun "I") with no citation-form rewriting; a `~`-fused unit would keep
  // its internal space, but none is distinctive of this work.
  for (const r of byExact.results) {
    assertEquals(r.term, fold(r.term));
    assert(!r.term.includes(" "));
  }
});

Deno.test("no target (no author) yields no keywords", async () => {
  const computer = await testComputer();
  // The target is an author, optionally narrowed to a work: no author, no
  // target — and a bare work (no author) is not a target either.
  for (const params of [{}, { work: "tw" }]) {
    const response = await computer.keywords(params);
    assertEquals(response.total, 0);
    assertEquals(response.results.length, 0);
    assertEquals(response.targetTokens, 0);
    assertEquals(response.referenceTokens, 0);
  }
});

Deno.test("relative rates are per 1000 tokens, to one decimal", async () => {
  const computer = await testComputer();
  const response = await computer.keywords({
    author: "test",
    work: "tw",
    min: 1,
  });
  for (const r of response.results) {
    assertEquals(
      r.targetRelative,
      Math.round((r.target / response.targetTokens) * 1000 * 10) / 10,
    );
    assertEquals(
      r.referenceRelative,
      Math.round((r.reference / response.referenceTokens) * 1000 * 10) / 10,
    );
  }
});

Deno.test("an exempt name counts as written, but under no lemma unless one has it", async () => {
  // "colour" is registered as a respelling of "color"; the exempt [p:Colour]
  // reads as itself, and no register reading has the lemma "colour".
  const { computer } = await openTestComputer(exemptCorpus());
  const target = { author: "hue", min: 1 };
  const lemma = await computer.keywords(target);
  const term = (rows: { term: string; target: number }[], name: string) =>
    rows.find((r) => r.term === name)?.target;
  assertEquals(term(lemma.results, "color"), 2);
  // Nothing else gains the name's count either: the target's over-represented
  // lemmas are exactly those of its own words.
  assertEquals(lemma.results.map((r) => r.term).sort(), [
    "and",
    "color",
    "of",
    "the",
  ]);
  const exact = await computer.keywords({ ...target, by: "exact" });
  assertEquals(term(exact.results, "colour"), 3);
});
