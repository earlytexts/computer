/**
 * The serve side's tables, read lazily through the Blobs port and memoised for
 * the life of the instance (in a Worker, the isolate). Nothing is read until a
 * route asks for it, and each route asks only for what it needs:
 *
 *   manifest()   manifest.json                     the topic routes
 *   catalogue()  catalogue.json                    the catalogue + slug lookups
 *   reading()    manifest + units                  the text, compare and
 *                                                  similarity routes
 *   analysis()   + catalogue, vocab, overlay, and  search and the statistics
 *                the postings header
 *
 * The postings themselves are never read whole on the request path: the
 * header (the per-surface offsets table) is read once, then each query reads
 * just its surfaces' pairs and readings by byte range. Only the corpus-wide
 * tallies (keywords, collocation totals) read the whole index, and a
 * deployment that cannot hold it (a Worker, 128 MB) turns that off with
 * `wholeIndex: false`, which makes them fail with an UnavailableError.
 *
 * Every table rests on the manifest, so its pipeline-version check runs before
 * any other table is trusted.
 */

import {
  ARTEFACT_FILES,
  bucketSurfaces,
  type CatalogueArtefact,
  groupEditionUnits,
  type Manifest,
  parseManifest,
  parsePostings,
  type Postings,
  type PostingsIndex,
  postingsRanges,
  postingsSplit,
  type ReadingTables,
  type ServeArtefacts,
  slicePostings,
  type SurfacePostings,
  uint32s,
  type UnitTable,
  type Vocab,
} from "../artefacts.ts";
import type { Blobs } from "../blobs.ts";
import { UnavailableError } from "../../types.ts";

export type Tables = {
  /** The edition list (its pipeline version checked). */
  manifest: () => Promise<Manifest>;
  /** The metadata tree and per-edition skeletons. */
  catalogue: () => Promise<CatalogueArtefact>;
  /** The edition list and unit table (the reading routes). */
  reading: () => Promise<ReadingTables>;
  /** Everything search and the statistics read. */
  analysis: () => Promise<ServeArtefacts>;
};

export type TableOptions = {
  /**
   * Whether the whole primary postings index may be read into memory for the
   * corpus-wide tallies (default true). A Worker passes false.
   */
  wholeIndex?: boolean;
};

export const loadTables = (
  blobs: Blobs,
  options: TableOptions = {},
): Tables => {
  const text = async (key: string): Promise<string> =>
    required(key, await blobs.getText(key));
  const json = async <T>(key: string): Promise<T> =>
    JSON.parse(await text(key)) as T;

  const manifest = once(async () =>
    parseManifest(await text(ARTEFACT_FILES.manifest))
  );
  // Every other table waits on the manifest's version check.
  const checked = <T>(key: string) =>
    once(async () => {
      await manifest();
      return json<T>(key);
    });
  const catalogue = checked<CatalogueArtefact>(ARTEFACT_FILES.catalogue);
  const units = checked<UnitTable>(ARTEFACT_FILES.units);
  const vocab = checked<Vocab>(ARTEFACT_FILES.vocab);
  const overlay = checked<{ affectedUnits: number[] }>(ARTEFACT_FILES.overlay);

  const reading = once(async (): Promise<ReadingTables> => {
    const [m, u] = await Promise.all([manifest(), units()]);
    return { manifest: m, units: u, editionUnits: groupEditionUnits(m, u) };
  });

  const analysis = once(async (): Promise<ServeArtefacts> => {
    const [tables, cat, voc, over, overlayBytes] = await Promise.all([
      reading(),
      catalogue(),
      vocab(),
      overlay(),
      blobs.get(ARTEFACT_FILES.postingsOriginal),
    ]);
    const split = postingsSplit(voc);
    const overlayPostings = parsePostings(
      required(ARTEFACT_FILES.postingsOriginal, overlayBytes),
      split,
    );
    return {
      ...tables,
      catalogue: cat,
      vocab: voc,
      postings: rangePostings(
        blobs,
        ARTEFACT_FILES.postings,
        split,
        options.wholeIndex ?? true,
      ),
      overlayPostings: memoryPostings(overlayPostings),
      affectedUnits: new Set(over.affectedUnits),
      ...bucketSurfaces(voc),
    };
  });

  return { manifest, catalogue, reading, analysis };
};

/**
 * A memoised async thunk: the first call starts the work and every call shares
 * it. A failure is not memoised, so a transient read error costs one request,
 * not the rest of the isolate's life.
 */
export const once = <T>(load: () => Promise<T>): () => Promise<T> => {
  let cached: Promise<T> | undefined;
  return () =>
    cached ??= load().catch((error) => {
      cached = undefined;
      throw error;
    });
};

/** Bytes (or text) that must exist: a missing table is a broken build. */
const required = <T>(key: string, value: T | null): T => {
  if (value === null) {
    throw new Error(`artefact ${key} is missing (rebuild the artefacts)`);
  }
  return value;
};

/** A PostingsIndex over a postings file already in memory (the overlay). */
const memoryPostings = (postings: Postings): PostingsIndex => ({
  surfaces: (ids) => Promise.resolve(slicePostings(postings, ids)),
  whole: () => Promise.resolve(postings),
});

const EMPTY: SurfacePostings = {
  pairs: new Uint32Array(0),
  readings: new Uint32Array(0),
};

/**
 * A PostingsIndex that reads a postings file by byte range: the offsets header
 * once, then two ranges (pairs, readings) per surface asked for, all issued in
 * parallel. `whole` reads the entire file once and keeps it, or — when the
 * deployment cannot hold it — refuses with an UnavailableError.
 */
const rangePostings = (
  blobs: Blobs,
  key: string,
  split: number,
  wholeIndex: boolean,
): PostingsIndex => {
  const header = once(async () =>
    uint32s(required(key, await blobs.getRange(key, 0, split * 4)))
  );
  const range = async (r: { offset: number; length: number }) =>
    uint32s(required(key, await blobs.getRange(key, r.offset, r.length)));
  const surface = async (
    offsets: Uint32Array,
    id: number,
  ): Promise<SurfacePostings> => {
    const ranges = postingsRanges(offsets, id);
    if (ranges.count === 0) return EMPTY;
    const [pairs, readings] = await Promise.all([
      range(ranges.pairs),
      range(ranges.readings),
    ]);
    return { pairs, readings };
  };
  const whole = once(async () =>
    parsePostings(required(key, await blobs.get(key)), split)
  );
  return {
    surfaces: async (ids) => {
      const offsets = await header();
      return Promise.all(ids.map((id) => surface(offsets, id)));
    },
    whole: wholeIndex ? whole : () =>
      Promise.reject(
        new UnavailableError(
          "keywords and collocations are not yet available on this " +
            "deployment (they read the whole postings index)",
        ),
      ),
  };
};
