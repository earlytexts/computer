/**
 * Test harness for the core seam. `openTestComputer` opens a `Computer` over an
 * in-memory corpus through the real `openComputer` front door (the same path the
 * entry points drive), keeping the artefact cache in memory — no temp directory,
 * no fixture files. The behavioural suite (tests/core/) drives this `Computer`;
 * the thin wiring tests (tests/wiring/) wrap it in the HTTP/MCP servers.
 *
 * `testData` exposes the lower-level artefact build (the in-memory `Artefacts`,
 * the serialized files, the loaded `ServeArtefacts`, a block store) for the
 * tests that care about the cache itself — io_test (the disk adapter),
 * cache_test (the freshness/codec optimisation), and the store/blobs tests.
 */

import type {
  ArtefactFiles,
  Artefacts,
  CorpusScan,
  ServeArtefacts,
} from "../src/core/artefacts.ts";
import { type Blobs, memoryBlobs } from "../src/core/blobs.ts";
import { type BlockStore, createBlockStore } from "../src/core/serve/store.ts";
import { loadTables } from "../src/core/serve/tables.ts";
import { buildArtefactsToDisk } from "../src/core/pipeline.ts";
import { type Io, openComputer, type Pages } from "../src/core/mod.ts";
import type { CatalogueFile, RawDoc } from "../src/core/build/catalogue.ts";
import type { Dictionary } from "@earlytexts/corpus/wire";
import type { Computer } from "../src/types.ts";
import {
  buildCatalogueOutput,
  type CatalogueOutput,
  CORPUS_ROOT,
  testCorpus,
} from "./corpus.ts";

/** A cheap content hash, so an edited corpus map looks stale to the freshness probe. */
const hash = (text: string): number => {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = (h * 33 + text.charCodeAt(i)) | 0;
  return h;
};

/**
 * An `Io` over an in-memory corpus and an in-memory artefact store: a faithful
 * adapter (the codec round-trip and freshness probe both run) that touches no
 * disk. `state.builds` counts rebuilds, so cache_test can watch the freshness
 * logic; the corpus map is read live, so adding a file makes the scan stale.
 */
export type MemoryHarness = {
  io: Io;
  /** The (mutable) corpus map; mutate it to make the next open rebuild. */
  files: Record<string, string>;
  state: { builds: number };
  /** Every serialized artefact file written so far (tables + per-edition). */
  written: () => ArtefactFiles;
};

export const memoryHarness = (
  files: Record<string, string> = testCorpus(),
): MemoryHarness => {
  let store: ArtefactFiles = new Map();
  const state = { builds: 0 };
  // Compile the corpus map to its `catalogue/` output, rebuilt when `files` changes
  // (cache_test mutates the map to simulate an edited corpus).
  let cache: { sig: string; output: CatalogueOutput } | undefined;
  const output = async (): Promise<CatalogueOutput> => {
    const sig = JSON.stringify(files);
    if (cache?.sig !== sig) {
      cache = { sig, output: await buildCatalogueOutput(files) };
    }
    return cache.output;
  };
  const io: Io = {
    readCatalogue: async () =>
      JSON.parse((await output()).catalogue) as CatalogueFile,
    readDocument: async (_corpusDir, docKey) => {
      const json = (await output()).documents.get(docKey);
      return json === undefined ? null : JSON.parse(json) as RawDoc;
    },
    readDictionary: async () =>
      JSON.parse((await output()).dictionary) as Dictionary,
    // Fingerprint the compiled catalogue and dictionary, as the disk adapter does.
    scanCorpus: async () => {
      const { catalogue, dictionary } = await output();
      return {
        files: catalogue.length + dictionary.length,
        modified: hash(`${catalogue}\0${dictionary}`),
      };
    },
    writeArtefacts: (_dir, written) => {
      store = new Map(written);
      state.builds++;
      return Promise.resolve();
    },
    blobs: () => memoryBlobs(() => store),
  };
  return { io, files, state, written: () => store };
};

const PATHS = { corpusDir: CORPUS_ROOT, artefactsDir: "memory" };

/** Open a `Computer` over a corpus map (the shared one by default). */
export const openTestComputer = async (
  files: Record<string, string> = testCorpus(),
): Promise<{ computer: Computer; pages: Pages; harness: MemoryHarness }> => {
  const harness = memoryHarness(files);
  const { computer, pages } = await openComputer(harness.io, PATHS);
  return { computer, pages, harness };
};

let shared: Promise<Computer> | undefined;

/** The shared `Computer` over the test corpus, opened once per test process. */
export const testComputer = (): Promise<Computer> =>
  shared ??= openTestComputer().then((r) => r.computer);

/* ----------------------- artefact-level fixtures ---------------------- */

export type TestData = {
  /** In-memory build output (includes text blobs and token streams). */
  built: Artefacts;
  /** The serialized artefact files (relpath → bytes), as written by the build. */
  files: ArtefactFiles;
  /** The artefacts loaded back into served state, as the server loads them. */
  artefacts: ServeArtefacts;
  /** Blobs over the built files, and a block store built on them. */
  blocks: Blobs;
  store: BlockStore;
  scan: CorpusScan;
  warnings: string[];
};

let loaded: Promise<TestData> | undefined;

/**
 * Build the test corpus's artefacts once per process, through the same pipeline
 * the entry points drive (`buildArtefactsToDisk`, then the serve side's lazy
 * tables) over an in-memory `Io` — codec round-trip included, no temp dir.
 */
export const testData = (): Promise<TestData> =>
  loaded ??= (async () => {
    const { io, written } = memoryHarness();
    const built = await buildArtefactsToDisk(io, CORPUS_ROOT, "memory");
    const blocks = io.blobs("memory");
    const artefacts = await loadTables(blocks).analysis();
    const store = createBlockStore(artefacts, blocks);
    const scan = await io.scanCorpus(CORPUS_ROOT);
    return {
      built,
      files: written(),
      artefacts,
      blocks,
      store,
      scan,
      warnings: built.manifest.warnings,
    };
  })();

/** A unit's extracted text, sliced from the built text blob. */
export const unitText = (data: TestData, unitIndex: number): string => {
  const { units, manifest } = data.artefacts;
  const ref = manifest.editions[units.edition[unitIndex]];
  const edition = data.built.editions.find((e) =>
    e.authors[0] === ref.authors[0] && e.work === ref.work &&
    e.edition === ref.edition
  )!;
  return edition.text.slice(
    units.blobOffset[unitIndex],
    units.blobOffset[unitIndex] + units.blobLength[unitIndex],
  );
};
