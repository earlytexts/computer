/**
 * The lazy block/token stores and the similarity/topic-model stores are the serve
 * side's on-disk caches — the same kind of internal optimisation cache_test
 * pins. These tests own the properties the rest of the suite never sees: the
 * block store's per-edition LRU evicts once it passes its cap, the token
 * stream hands back exactly each unit's tokens, and a missing large artefact
 * is reported clearly rather than crashing obscurely.
 */

import { assert, assertEquals, assertRejects } from "@std/assert";
import { SIMILAR_BIN, SIMILAR_JSON } from "../../src/core/artefacts.ts";
import { memoryBlobs } from "../../src/core/blobs.ts";
import {
  createBlockStore,
  createSimilarStore,
  createTokenStore,
  createTopicsStore,
} from "../../src/core/serve/store.ts";
import { extractText, tokenize } from "../../src/core/text/mod.ts";
import { fold } from "@earlytexts/corpus/wire";
import { testData, unitText } from "../helpers.ts";

/** Two unit indices that belong to different editions. */
const twoEditionUnits = (edition: ArrayLike<number>): [number, number] => {
  const first = 0;
  const other = Array.from(edition).findIndex((e) => e !== edition[first]);
  return [first, other];
};

Deno.test("the block store evicts the least-recently-used edition past its cap", async () => {
  const data = await testData();
  const [a, b] = twoEditionUnits(data.artefacts.units.edition);
  assert(b !== -1, "fixture needs at least two editions");
  // A cap of one edition: reading a block from a second edition evicts the
  // first, and re-reading it reloads — still the right text either way. (block,
  // unlike unitBlock, loads a whole edition through the LRU.)
  const store = createBlockStore(data.artefacts, data.blocks, 1);
  assertEquals(extractText(await store.block(a)).text, unitText(data, a));
  assertEquals(extractText(await store.block(b)).text, unitText(data, b));
  assertEquals(extractText(await store.block(a)).text, unitText(data, a));
});

Deno.test("the token store hands back each unit's tokens as surface ids", async () => {
  const data = await testData();
  const { units } = data.artefacts;
  const { vocab } = data.built;
  const tokens = createTokenStore(units, data.artefacts.overlay, data.blocks);
  // Every unit, in a scrambled order: each stream is its block's tokens,
  // folded, as ids into the sorted surfaces.
  const all = Array.from(units.tokenCount, (_, unit) => unit).reverse();
  const seen = new Map<number, string[]>();
  await tokens.each(all, (unit, surfaces) => {
    seen.set(unit, [...surfaces].map((id) => vocab.surfaces[id]));
  });
  assertEquals(seen.size, all.length);
  for (const unit of [0, units.tokenCount.length - 1]) {
    const block = await createBlockStore(data.artefacts, data.blocks)
      .unitBlock(unit);
    assertEquals(
      seen.get(unit),
      tokenize(block).map((token) => fold(token.text)),
    );
  }

  // In the original text, a unit with editorial markup reads its original
  // tokens; the others read as in the edited text.
  const [edited] = data.artefacts.overlay.affectedUnits;
  const original = new Map<number, string[]>();
  await tokens.each([edited, 0], (unit, surfaces) => {
    original.set(unit, [...surfaces].map((id) => vocab.surfaces[id]));
  }, "original");
  const block = await createBlockStore(data.artefacts, data.blocks)
    .unitBlock(edited);
  assertEquals(
    original.get(edited),
    tokenize(block, { version: "original" }).map((token) => fold(token.text)),
  );
  assert(original.get(edited)!.join() !== seen.get(edited)!.join());
  assertEquals(original.get(0), seen.get(0));
});

/** Blobs that hold nothing — every read misses. */
const emptyReader = memoryBlobs(() => new Map());

Deno.test("a missing similarity artefact is reported, not a cryptic crash", async () => {
  await assertRejects(
    () => createSimilarStore(emptyReader).ranked("any", 1),
    Error,
    `artefact ${SIMILAR_JSON} is missing`,
  );
  // The index without its rows: a known target's read reports the rows file.
  const { files } = await testData();
  const indexOnly = memoryBlobs(() =>
    new Map([[SIMILAR_JSON, files.get(SIMILAR_JSON)!]])
  );
  const key = Object.keys(
    JSON.parse(new TextDecoder().decode(files.get(SIMILAR_JSON)!)).targets,
  ).find((k) => k.startsWith("edition\t"))!;
  await assertRejects(
    () => createSimilarStore(indexOnly).ranked(key, 1),
    Error,
    `artefact ${SIMILAR_BIN} is missing`,
  );
});

Deno.test("the token store keeps a call's reads within its budget, across both streams", async () => {
  // Forty units of 20,000 tokens (80 kB each): the even ones in the edited
  // stream, more than the default 64 kB gap apart, so each is its own read
  // until a budget forces the gap wider; the odd ones have editorial markup,
  // so the original text reads them from the second stream.
  const UNITS = 40, TOKENS = 20_000;
  const tokenCount = new Array(UNITS).fill(TOKENS);
  const odd = tokenCount.map((_, u) => u).filter((u) => u % 2 === 1);
  const stream = (units: number) => {
    const ids = new Uint32Array(units * TOKENS);
    for (let u = 0; u < units; u++) ids.fill(u, u * TOKENS, (u + 1) * TOKENS);
    return new Uint8Array(ids.buffer);
  };
  const files = new Map([
    ["tokens.bin", stream(UNITS)],
    ["tokens-original.bin", stream(odd.length)],
  ]);
  const inner = memoryBlobs(() => files);
  const reads = new Map<string, number>();
  const blobs = {
    ...inner,
    getRange: (key: string, offset: number, length: number) => {
      reads.set(key, (reads.get(key) ?? 0) + 1);
      return inner.getRange(key, offset, length);
    },
  };
  const tokens = createTokenStore(
    { tokenCount },
    {
      affectedUnits: odd,
      tokenCounts: odd.map(() => TOKENS),
    } as unknown as Parameters<typeof createTokenStore>[1],
    blobs,
  );
  const visit = async (
    version: "edited" | "original",
    maxReads?: number,
  ) => {
    reads.clear();
    const seen = new Set<number>();
    // The edited text wants the even units only, so its ranges are spread;
    // the original wants them all (the odd from the second stream).
    const wanted = tokenCount.map((_, u) => u)
      .filter((u) => version === "original" || u % 2 === 0);
    await tokens.each(
      wanted,
      (unit, surfaces) => {
        // The edited stream holds the unit's index; the original, its rank
        // among the odd units.
        const id = version === "original" && unit % 2 === 1
          ? (unit - 1) / 2
          : unit;
        assertEquals(surfaces.length, TOKENS);
        assert(surfaces.every((s) => s === id));
        seen.add(unit);
      },
      version,
      maxReads,
    );
    assertEquals(seen.size, wanted.length);
    return [...reads.values()].reduce((a, b) => a + b, 0);
  };

  // Unbudgeted, the 20 spread units are 20 reads (within the default 32).
  assertEquals(await visit("edited"), 20);
  assert(await visit("original") <= 32);
  // A smaller budget widens the gap until the reads fit it.
  assert(await visit("edited", 4) <= 4);
  // The original text needs both streams; they share the one budget, each
  // getting at least one read.
  assertEquals(await visit("original", 2), 2);
  assertEquals(reads.get("tokens.bin"), 1);
  assertEquals(reads.get("tokens-original.bin"), 1);
  assert(await visit("original", 6) <= 6);
});

Deno.test("a missing topic-model artefact is reported, not a cryptic crash", async () => {
  const topics = createTopicsStore(emptyReader);
  await assertRejects(
    () => topics.model(),
    Error,
    "topic-model artefact is missing",
  );
});

Deno.test("a missing blocks file degrades to empty; a missing token stream is reported", async () => {
  // A reader that finds nothing (a partial/corrupt artefacts directory): the
  // block store yields no blocks, and the token store names the missing file.
  const data = await testData();
  const blocks = createBlockStore(data.artefacts, emptyReader);
  // The edition has no readable blocks file, so the map is empty.
  await blocks.block(0); // readEditionBlocks sees a null text and returns empty
  const tokens = createTokenStore(
    data.artefacts.units,
    data.artefacts.overlay,
    emptyReader,
  );
  await assertRejects(
    () => tokens.each([0], () => {}),
    Error,
    "artefact tokens.bin is missing",
  );
});
