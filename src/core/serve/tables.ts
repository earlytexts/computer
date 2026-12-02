/**
 * The serve side's tables, read lazily through the Blobs port and memoised for
 * the life of the instance (in a Worker, the isolate). Nothing is read until a
 * route asks for it, and each route asks only for what it needs:
 *
 *   manifest()   manifest.json                     the vector routes
 *   catalogue()  catalogue.json                    the page build (no route
 *                                                  reads it: the reading and
 *                                                  compare routes use pages)
 *   reading()    manifest + units                  the block and token stores
 *   analysis()   + vocab, overlay, and the         search and the statistics
 *                postings header
 *
 * The postings themselves are never read whole: the header (the per-surface
 * offsets table) is read once, then each query reads just its surfaces' pairs
 * and readings by byte range. The corpus-wide tallies (keywords, collocation
 * totals) sum the count tables instead (counts.ts).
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
import { type Blobs, required } from "../blobs.ts";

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

export const loadTables = (blobs: Blobs): Tables => {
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
    const [tables, voc, over, overlayBytes] = await Promise.all([
      reading(),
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
      vocab: voc,
      postings: rangePostings(blobs, ARTEFACT_FILES.postings, split),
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

/** A PostingsIndex over a postings file already in memory (the overlay). */
const memoryPostings = (postings: Postings): PostingsIndex => ({
  surfaces: (ids) => Promise.resolve(slicePostings(postings, ids)),
});

const EMPTY: SurfacePostings = {
  pairs: new Uint32Array(0),
  readings: new Uint32Array(0),
};

/**
 * A PostingsIndex that reads a postings file by byte range: the offsets header
 * once, then two ranges (pairs, readings) per surface asked for, all issued in
 * parallel.
 */
const rangePostings = (
  blobs: Blobs,
  key: string,
  split: number,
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
  return {
    surfaces: async (ids) => {
      const offsets = await header();
      return Promise.all(ids.map((id) => surface(offsets, id)));
    },
  };
};
