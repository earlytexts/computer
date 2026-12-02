/**
 * The serve side's lazy tables (serve/tables.ts) and pre-rendered pages
 * (serve/pages.ts), through `serveComputer`: the properties a Worker relies on
 * and the behavioural suite never sees. Tables are read only when a route
 * needs them, and the reading routes need none; nothing reads the whole
 * postings index (the corpus-wide tallies sum the count tables); and a missing
 * table is reported clearly, without poisoning later reads.
 */

import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  ARTEFACT_FILES,
  COUNT_LABELS,
  COUNTS_BIN,
  COUNTS_JSON,
  SIMILAR_BIN,
  SIMILAR_JSON,
} from "../../src/core/artefacts.ts";
import { type Blobs, memoryBlobs } from "../../src/core/blobs.ts";
import {
  CATALOGUE_PAGE,
  packKey,
  PAGES_JSON,
  WORKS_PAGE,
} from "../../src/core/pages.ts";
import { serveComputer } from "../../src/core/mod.ts";
import {
  createPages,
  pageJson,
  type Pages,
} from "../../src/core/serve/pages.ts";
import {
  DICTIONARY_BIN,
  DICTIONARY_JSON,
  POSTINGS_FILES,
  POSTINGS_ORIGINAL,
} from "../../src/core/queryIndex.ts";
import { testData } from "../helpers.ts";

/**
 * Blobs over the built test artefacts that record every key read, and
 * separately every key read whole.
 */
const recording = async (): Promise<
  { blobs: Blobs; keys: Set<string>; whole: Set<string> }
> => {
  const { files } = await testData();
  const inner = memoryBlobs(() => files);
  const keys = new Set<string>();
  const whole = new Set<string>();
  const note = <A extends unknown[], R>(
    read: (key: string, ...rest: A) => R,
    all = false,
  ) =>
  (key: string, ...rest: A): R => {
    keys.add(key);
    if (all) whole.add(key);
    return read(key, ...rest);
  };
  return {
    blobs: {
      get: note(inner.get, true),
      getText: note(inner.getText, true),
      getRange: note(inner.getRange),
    },
    keys,
    whole,
  };
};

Deno.test("a serve-only computer reads each table only when a route needs it", async () => {
  const { blobs, keys, whole } = await recording();
  const computer = serveComputer(blobs);
  assertEquals(keys.size, 0); // opening reads nothing

  // The catalogue and the reading routes answer from pre-rendered pages: the
  // catalogue page, then the route index and one edition's pack. No table.
  await computer.catalogue();
  assertEquals([...keys], [CATALOGUE_PAGE]);
  await computer.edition("test", "tw");
  await computer.section("test", "tw", "1750", ["1"], "original");
  assertEquals(
    [...keys].sort(),
    [
      CATALOGUE_PAGE,
      PAGES_JSON,
      packKey("test/tw", "1750"),
      packKey("test/tw", "1760"),
    ].sort(),
  );

  // Search reads the unit columns, the dictionary (a shard by range) and a
  // merged list (by range), and the citations of its page; no route reads the
  // catalogue table (only the page build does).
  const before = new Set(whole);
  await computer.search({ q: "liberty" });
  for (
    const key of [
      ARTEFACT_FILES.manifest,
      ARTEFACT_FILES.units,
      ARTEFACT_FILES.unitsCite,
      DICTIONARY_JSON,
      DICTIONARY_BIN,
      POSTINGS_FILES.lemma,
    ]
  ) assert(keys.has(key), key);
  assert(!keys.has(ARTEFACT_FILES.catalogue));
  // Only the small tables are read whole; the dictionary, postings and
  // citations by range.
  assertEquals(
    [...whole].filter((key) => !before.has(key)).sort(),
    [
      ARTEFACT_FILES.manifest,
      ARTEFACT_FILES.overlay,
      ARTEFACT_FILES.units,
      DICTIONARY_JSON,
    ].sort(),
  );
});

Deno.test("the vector routes read the manifest and their own model, not the index", async () => {
  // The analysis tables (catalogue, vocabulary, overlay, postings) cost a
  // Worker most of a cold request's CPU; similarity and topics use none of
  // them. Topics need only the manifest; similarity adds the unit table (for
  // section titles).
  const analysisOnly = [
    ARTEFACT_FILES.catalogue,
    ARTEFACT_FILES.overlay,
    DICTIONARY_JSON,
    DICTIONARY_BIN,
    ...Object.values(POSTINGS_FILES),
    POSTINGS_ORIGINAL,
  ];
  const target = { author: "test", work: "tw" };

  const topics = await recording();
  const topicsComputer = serveComputer(topics.blobs);
  assert((await topicsComputer.topics({})).k > 0);
  assert((await topicsComputer.topicMix(target)).found);
  assertEquals(topics.keys.has(ARTEFACT_FILES.manifest), true);
  assertEquals(topics.keys.has(ARTEFACT_FILES.units), false);
  for (const key of analysisOnly) assertEquals(topics.keys.has(key), false);

  // Similarity is precomputed at build time: a request reads the manifest and
  // the similarity index, then one range of the ranked results. Neither the
  // unit table nor the DTM (nor the topic model) is read.
  const similar = await recording();
  const similarComputer = serveComputer(similar.blobs);
  for (const level of ["section", "edition", "work"] as const) {
    const path = level === "section" ? ["1"] : undefined;
    assert((await similarComputer.similar({ ...target, level, path })).found);
  }
  assertEquals([...similar.keys].sort(), [
    ARTEFACT_FILES.manifest,
    SIMILAR_BIN,
    SIMILAR_JSON,
  ]);
});

Deno.test("keywords read only the count tables, and nothing reads the whole index", async () => {
  // Keywords sum the scope's editions' count vectors: the manifest (to resolve
  // the scope), the count index, the vectors by range, and the group labels.
  const keywords = await recording();
  const computer = serveComputer(keywords.blobs);
  const response = await computer.keywords({
    author: "test",
    work: "tw",
    min: 1,
  });
  assert(response.total > 0);
  assertEquals(
    [...keywords.keys].sort(),
    [
      COUNT_LABELS.lemma,
      COUNTS_BIN,
      COUNTS_JSON,
      ARTEFACT_FILES.manifest,
    ].sort(),
  );
  assertEquals(keywords.whole.has(COUNTS_BIN), false);

  // Collocations read the node's postings and token streams by range, and
  // their totals from the count tables; the postings are never read whole.
  const collocations = await recording();
  const other = serveComputer(collocations.blobs);
  assert((await other.collocations({ q: "liberty", min: 1 })).total > 0);
  assert(collocations.keys.has(COUNTS_BIN));
  for (const key of [...Object.values(POSTINGS_FILES), DICTIONARY_BIN]) {
    assertEquals(collocations.whole.has(key), false, key);
  }
  assertEquals(collocations.whole.has(COUNTS_BIN), false);
});

Deno.test("a missing table is reported, and a later read retries", async () => {
  const { files } = await testData();
  const partial = new Map(files);
  partial.delete(CATALOGUE_PAGE);
  let current = partial;
  const computer = serveComputer(memoryBlobs(() => current));
  await assertRejects(
    () => computer.catalogue(),
    Error,
    `artefact ${CATALOGUE_PAGE} is missing`,
  );
  // The failure was not memoised: once the table appears, it is read.
  current = files;
  assert((await computer.catalogue()).authors.length > 0);
});

Deno.test("the pages refuse a route index from another pipeline version", async () => {
  const { files } = await testData();
  const tampered = new Map(files);
  const routes = JSON.parse(new TextDecoder().decode(files.get(PAGES_JSON)!));
  tampered.set(
    PAGES_JSON,
    new TextEncoder().encode(
      JSON.stringify({ ...routes, pipelineVersion: "x0" }),
    ),
  );
  await assertRejects(
    () =>
      createPages(memoryBlobs(() => tampered)).read(
        "edition",
        "test",
        "tw",
        undefined,
        [],
        "edited",
      ),
    Error,
    "pipeline",
  );
});

Deno.test("pack indexes are kept under an LRU, and a failed read is retried", async () => {
  const { files } = await testData();
  const reference = createPages(memoryBlobs(() => files));
  const read = (pages: Pages, edition: string) =>
    pages.read("edition", "test", "tw", edition, [], "edited")
      .then((page) => page && pageJson(page));
  // A cap of one pack: reading a second edition evicts the first, and
  // re-reading it loads its index again — the right page either way.
  const small = createPages(memoryBlobs(() => files), 1);
  for (const edition of ["1750", "1760", "1750"]) {
    assertEquals(await read(small, edition), await read(reference, edition));
  }
  // A pack that cannot be read fails that request only.
  const missing = new Map(files);
  missing.delete(packKey("test/tw", "1760"));
  let current = missing;
  const flaky = createPages(memoryBlobs(() => current));
  await assertRejects(() => read(flaky, "1760"), Error, "is missing");
  current = files;
  assertEquals(await read(flaky, "1760"), await read(reference, "1760"));
});

Deno.test("the compare routes read their work's entry and their blocks, not the tables", async () => {
  const { blobs, keys } = await recording();
  const computer = serveComputer(blobs);
  assert((await computer.compare("test", "tw", "1750", "1760")) !== undefined);
  assertEquals([...keys].sort(), [PAGES_JSON, WORKS_PAGE].sort());
  // The section diff adds only the two editions' blocks files, read by range.
  const diff = await computer.compareSection(
    "test",
    "tw",
    "1760",
    "1750",
    ["1"],
  );
  assert(diff !== undefined && diff.blocks.length > 0);
  const extra = [...keys].filter((k) => k !== PAGES_JSON && k !== WORKS_PAGE);
  assert(extra.length > 0);
  for (const key of extra) assert(key.endsWith("/blocks.jsonl"), key);
});
