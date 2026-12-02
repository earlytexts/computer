/**
 * The serve side's tables, read lazily through the Blobs port and memoised for
 * the life of the instance (in a Worker, the isolate). Nothing is read until a
 * route asks for it, and each route asks only for what it needs:
 *
 *   manifest()   manifest.json                     the vector routes, keywords
 *   catalogue()  catalogue.json                    the page build (no route
 *                                                  reads it: the reading and
 *                                                  compare routes use pages)
 *   reading()    manifest + units.bin              the block and token stores
 *   analysis()   + overlay.json, the citation and  search and the statistics
 *                dictionary readers
 *
 * Nothing here is parsed beyond the manifest and two small JSON files: the
 * unit table is binary columns, the dictionary is read a shard at a time, and
 * the postings and citations by range for just what a request needs (see
 * queryIndex.ts). The corpus-wide tallies (keywords, collocation totals) sum
 * the count tables instead (counts.ts).
 *
 * Every table rests on the manifest, so its pipeline-version check runs before
 * any other table is trusted.
 */

import {
  ARTEFACT_FILES,
  type CatalogueArtefact,
  groupEditionUnits,
  type Manifest,
  type Overlay,
  parseCitation,
  parseManifest,
  parseUnits,
  type ReadingTables,
  type ServeArtefacts,
  type UnitColumns,
} from "../artefacts.ts";
import { type Blobs, readRanges, required } from "../blobs.ts";
import { once } from "./memo.ts";
import { createQueryIndex } from "./queryIndex.ts";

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

  const manifest = once(async () =>
    parseManifest(await text(ARTEFACT_FILES.manifest))
  );
  // Every other table waits on the manifest's version check.
  const checked = <T>(key: string) =>
    once(async () => {
      await manifest();
      return JSON.parse(await text(key)) as T;
    });
  const catalogue = checked<CatalogueArtefact>(ARTEFACT_FILES.catalogue);
  const overlay = checked<Overlay>(ARTEFACT_FILES.overlay);

  const reading = once(async (): Promise<ReadingTables> => {
    const [m, bytes] = await Promise.all([
      manifest(),
      blobs.get(ARTEFACT_FILES.units),
    ]);
    const units = parseUnits(required(ARTEFACT_FILES.units, bytes));
    return { manifest: m, units, editionUnits: groupEditionUnits(m, units) };
  });

  const analysis = once(async (): Promise<ServeArtefacts> => {
    const [tables, over] = await Promise.all([reading(), overlay()]);
    return {
      ...tables,
      affectedUnits: new Set(over.affectedUnits),
      overlay: over,
      citations: citations(blobs, tables.units),
      index: createQueryIndex(blobs),
    };
  });

  return { manifest, catalogue, reading, analysis };
};

/** Citation lines this close together are read as one request. */
const CITE_READS = { gap: 4096, maxReads: 8 };

/** Units' citation strings, read by range from units-cite.jsonl. */
const citations = (blobs: Blobs, units: UnitColumns) =>
async (
  wanted: number[],
) =>
  (await readRanges(
    blobs,
    ARTEFACT_FILES.unitsCite,
    wanted.map((u) => [units.cite[u], units.cite[u + 1] - units.cite[u]]),
    CITE_READS,
  )).map(parseCitation);
