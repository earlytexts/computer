/**
 * The serve side's lazy tables (serve/tables.ts), through `serveComputer`: the
 * properties a Worker relies on and the behavioural suite never sees. Tables
 * are read only when a route needs them; a deployment that cannot hold the
 * whole postings index refuses the corpus-wide tallies with an
 * UnavailableError instead of running out of memory; and a missing table is
 * reported clearly, without poisoning later reads.
 */

import { assert, assertEquals, assertRejects } from "@std/assert";
import { ARTEFACT_FILES } from "../../src/core/artefacts.ts";
import { type Blobs, memoryBlobs } from "../../src/core/blobs.ts";
import { serveComputer } from "../../src/core/mod.ts";
import { UnavailableError } from "../../src/types.ts";
import { testComputer, testData } from "../helpers.ts";

/** Blobs over the built test artefacts that record every key read. */
const recording = async (): Promise<{ blobs: Blobs; keys: Set<string> }> => {
  const { files } = await testData();
  const inner = memoryBlobs(() => files);
  const keys = new Set<string>();
  const note = <A extends unknown[], R>(
    read: (key: string, ...rest: A) => R,
  ) =>
  (key: string, ...rest: A): R => {
    keys.add(key);
    return read(key, ...rest);
  };
  return {
    blobs: {
      get: note(inner.get),
      getText: note(inner.getText),
      getRange: note(inner.getRange),
    },
    keys,
  };
};

Deno.test("a serve-only computer reads each table only when a route needs it", async () => {
  const { blobs, keys } = await recording();
  const computer = serveComputer(blobs);
  assertEquals(keys.size, 0); // opening reads nothing

  await computer.catalogue();
  assertEquals([...keys].sort(), [
    ARTEFACT_FILES.catalogue,
    ARTEFACT_FILES.manifest,
  ]);

  // A reading route adds the unit table and an edition's blocks, not the index.
  await computer.edition("test", "tw");
  assert(keys.has(ARTEFACT_FILES.units));
  assert(!keys.has(ARTEFACT_FILES.vocab));
  assert(!keys.has(ARTEFACT_FILES.postings));

  // Search reads the vocabulary and the postings (by range).
  await computer.search({ q: "liberty" });
  assert(keys.has(ARTEFACT_FILES.vocab));
  assert(keys.has(ARTEFACT_FILES.postings));
});

Deno.test("without the whole index, search works and the corpus-wide tallies are unavailable", async () => {
  const { files } = await testData();
  const computer = serveComputer(memoryBlobs(() => files), {
    wholeIndex: false,
  });
  const reference = await testComputer();
  // Range-read search answers exactly as the in-memory computer does.
  assertEquals(
    await computer.search({ q: "liberty of the press" }),
    await reference.search({ q: "liberty of the press" }),
  );
  assertEquals(
    await computer.frequency({ q: "liberty", editions: "all" }),
    await reference.frequency({ q: "liberty", editions: "all" }),
  );
  await assertRejects(
    () => computer.keywords({ author: "test", work: "tw", min: 1 }),
    UnavailableError,
    "not yet available",
  );
  await assertRejects(
    () => computer.collocations({ q: "liberty" }),
    UnavailableError,
  );
});

Deno.test("a missing table is reported, and a later read retries", async () => {
  const { files } = await testData();
  const partial = new Map(files);
  partial.delete(ARTEFACT_FILES.catalogue);
  let current = partial;
  const computer = serveComputer(memoryBlobs(() => current));
  await assertRejects(
    () => computer.catalogue(),
    Error,
    `artefact ${ARTEFACT_FILES.catalogue} is missing`,
  );
  // The failure was not memoised: once the table appears, it is read.
  current = files;
  assert((await computer.catalogue()).authors.length > 0);
});
