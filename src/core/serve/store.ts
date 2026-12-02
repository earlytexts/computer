/**
 * Serve-time block access and catalogue lookups. The tables are read by
 * tables.ts; this module reads block content, token streams, and the vector
 * artefacts lazily through the injected Blobs port, and resolves catalogue
 * slugs to entries.
 *
 * Block content is fetched lazily: a single search hit by byte range
 * (BlockStore.unitBlock), and the text/compare routes a whole edition at a time
 * under a small LRU (block/blocks).
 */

import type { Block } from "@earlytexts/markit";
import {
  ARTEFACT_FILES,
  type AuthorEntry,
  type CatalogueArtefact,
  editionDir,
  type EditionEntry,
  type Overlay,
  parseTopics,
  type ReadingTables,
  SIMILAR_BIN,
  SIMILAR_JSON,
  type SimilarDoc,
  type SimilarIndex,
  type Topics,
  TOPICS_BIN,
  TOPICS_JSON,
  uint32s,
  type WorkEntry,
} from "../artefacts.ts";
import { type Blobs, eachRange, required } from "../blobs.ts";
import { once } from "./memo.ts";

/* --------------------------- block store ----------------------------- */

/** Read and parse a whole edition's blocks, keyed by unit index. */
const readEditionBlocks = async (
  artefacts: ReadingTables,
  blobs: Blobs,
  editionIndex: number,
): Promise<Map<number, Block>> => {
  const blocks = new Map<number, Block>();
  const ref = artefacts.manifest.editions[editionIndex];
  // readEditionBlocks only runs for an edition that owns units, which always has
  // an editionUnits entry.
  const unitIndices = artefacts.editionUnits[editionIndex]!;
  const text = await blobs.getText(`${editionDir(ref)}/blocks.jsonl`);
  if (text === null) return blocks; // a stub edition has no blocks file
  let line = 0;
  for (const json of text.split("\n")) {
    if (json === "") continue;
    blocks.set(unitIndices[line], JSON.parse(json) as Block);
    line++;
  }
  return blocks;
};

/**
 * Reads block content for the text and compare routes, caching whole editions
 * (parsed blocks.jsonl) under a small LRU. A request touches one edition (or
 * two, when comparing, plus any borrowed in composite editions), so a handful
 * of cached editions covers concurrent reads without holding the whole corpus.
 * `unitBlock` bypasses the LRU to read a single block by byte range, for search
 * hits that touch one block each across many editions.
 */
export type BlockStore = {
  /** The compiled block at a unit index. */
  block: (unitIndex: number) => Promise<Block>;
  /** The compiled blocks at several unit indices, in the given order. */
  blocks: (unitIndices: number[]) => Promise<Block[]>;
  /** One unit's compiled block, read directly by byte range (no caching). */
  unitBlock: (unitIndex: number) => Promise<Block>;
};

export const createBlockStore = (
  artefacts: ReadingTables,
  blobs: Blobs,
  maxEditions = 8,
): BlockStore => {
  const cache = new Map<number, Promise<Map<number, Block>>>();
  const edition = (editionIndex: number): Promise<Map<number, Block>> => {
    const cached = cache.get(editionIndex);
    if (cached !== undefined) {
      cache.delete(editionIndex); // reinsert as most-recently-used
      cache.set(editionIndex, cached);
      return cached;
    }
    const loading = readEditionBlocks(artefacts, blobs, editionIndex);
    cache.set(editionIndex, loading);
    while (cache.size > maxEditions) {
      cache.delete(cache.keys().next().value!);
    }
    return loading;
  };
  const block = async (unitIndex: number): Promise<Block> => {
    const blocks = await edition(artefacts.units.edition[unitIndex]);
    // The edition's block map is keyed by each of its own unit indices, and this
    // unit belongs to that edition, so the lookup always hits.
    return blocks.get(unitIndex)!;
  };
  const unitBlock = async (unitIndex: number): Promise<Block> => {
    const ref = artefacts.manifest.editions[artefacts.units.edition[unitIndex]];
    // A unit's edition always has a blocks file (a stub edition has no units).
    const bytes = await blobs.getRange(
      `${editionDir(ref)}/blocks.jsonl`,
      artefacts.units.byteOffset[unitIndex],
      artefacts.units.byteLength[unitIndex],
    );
    return JSON.parse(new TextDecoder().decode(bytes!)) as Block;
  };
  return {
    block,
    blocks: (unitIndices) => Promise.all(unitIndices.map(block)),
    unitBlock,
  };
};

/* --------------------------- token store ----------------------------- */

/**
 * Reads the ordered token stream (tokens.bin) for the routes that need to know
 * what stands next to a token: the collocation windows and the concordance
 * sort keys. A unit's tokens are the surface ids after the token counts of the
 * units before it, so any set of units is a set of byte ranges. They are read
 * in few, bounded spans (neighbouring units together, at most a few spans held
 * at once) and handed to a visitor, which keeps what it needs; nothing else is
 * kept, so a scope of any size is read in bounded memory.
 */
export type TokenStore = {
  /**
   * Visit each unit's tokens (surface ids, in reading order) in a text
   * version: the edited text's, or the original's (which differs only in the
   * units with editorial markup, read from tokens-original.bin). Units are
   * visited in no set order; the ids are valid only during the visit.
   *
   * A call makes at most `maxReads` reads (default `TOKEN_MAX_READS`), shared
   * between the two streams when the original text needs both, each getting
   * at least one. The bound yields only to the span cap: a call wanting more
   * than `maxReads` spans of 4 MB reads in 4 MB spans regardless.
   */
  each: (
    units: number[],
    visit: (unit: number, surfaces: Uint32Array) => void,
    version?: "edited" | "original",
    maxReads?: number,
  ) => Promise<void>;
};

/**
 * The most token-stream reads one request should make: Worker subrequests are
 * capped per request, so callers making several `each` calls split this.
 */
export const TOKEN_MAX_READS = 32;

/** How the token stream is read: few requests, bounded spans in flight. */
const TOKEN_READS = {
  gap: 64 * 1024,
  maxSpan: 4 * 1024 * 1024,
  inFlight: 4,
};

export const createTokenStore = (
  units: { tokenCount: ArrayLike<number> },
  overlay: Overlay,
  blobs: Blobs,
): TokenStore => {
  // Byte range of every unit's run in the edited stream, and of each overlay
  // unit's in the original one.
  const edited = runs(units.tokenCount);
  const original = new Map<number, [number, number]>();
  runs(overlay.tokenCounts).forEach((range, i) =>
    original.set(overlay.affectedUnits[i], range)
  );
  const read = (
    key: string,
    ranges: [number, number][],
    wanted: number[],
    maxReads: number,
    visit: (unit: number, surfaces: Uint32Array) => void,
  ) =>
    eachRange(
      blobs,
      key,
      ranges,
      { ...TOKEN_READS, maxReads },
      (i, bytes) => visit(wanted[i], uint32s(bytes)),
    );
  return {
    each: async (
      wanted,
      visit,
      version = "edited",
      maxReads = TOKEN_MAX_READS,
    ) => {
      const fromOriginal = version === "original"
        ? wanted.filter((unit) => original.has(unit))
        : [];
      const rest = fromOriginal.length === 0
        ? wanted
        : wanted.filter((unit) => !original.has(unit));
      const restRanges = rest.map((unit) => edited[unit]);
      const originalRanges = fromOriginal.map((unit) => original.get(unit)!);
      const originalReads = shareOf(maxReads, originalRanges, restRanges);
      await Promise.all([
        read(
          ARTEFACT_FILES.tokens,
          restRanges,
          rest,
          maxReads - originalReads,
          visit,
        ),
        read(
          ARTEFACT_FILES.tokensOriginal,
          originalRanges,
          fromOriginal,
          originalReads,
          visit,
        ),
      ]);
    },
  };
};

/**
 * The reads of `maxReads` to give the ranges `part`, in proportion to their
 * bytes against `others'`: none when it has no ranges, all when the others
 * have none, otherwise at least one each.
 */
const shareOf = (
  maxReads: number,
  part: [number, number][],
  others: [number, number][],
): number => {
  if (part.length === 0) return 0;
  if (others.length === 0) return maxReads;
  const bytes = (ranges: [number, number][]) =>
    ranges.reduce((sum, [, length]) => sum + length, 0);
  const share = Math.round(
    maxReads * bytes(part) / (bytes(part) + bytes(others)),
  );
  return Math.min(Math.max(share, 1), maxReads - 1);
};

/** Consecutive runs of these many Uint32 tokens, as byte ranges. */
const runs = (counts: ArrayLike<number>): [number, number][] => {
  const out: [number, number][] = [];
  let at = 0;
  for (let i = 0; i < counts.length; i++) {
    out.push([at, counts[i] * 4]);
    at += counts[i] * 4;
  }
  return out;
};

/* -------------------------- similarity store ------------------------- */

/**
 * Reads the build's precomputed similarity rankings. The index (similar.json:
 * document labels and where each target's rows sit) is read once and kept;
 * each request then reads only the rows it returns, by range from
 * similar.bin.
 */
export type SimilarStore = {
  /**
   * The first `limit` ranked rows of the target filed under `key`
   * (`similarKey`), or undefined when the build stored none (the target is
   * unknown or has no indexed text).
   */
  ranked: (
    key: string,
    limit: number,
  ) => Promise<{ doc: SimilarDoc; score: number }[] | undefined>;
};

export const createSimilarStore = (blobs: Blobs): SimilarStore => {
  const index = once(async (): Promise<SimilarIndex> =>
    JSON.parse(required(SIMILAR_JSON, await blobs.getText(SIMILAR_JSON)))
  );
  return {
    ranked: async (key, limit) => {
      const { docs, targets } = await index();
      const entry = Object.hasOwn(targets, key) ? targets[key] : undefined;
      if (entry === undefined) return undefined;
      const count = Math.min(entry[1], limit);
      if (count === 0) return [];
      const words = uint32s(
        required(
          SIMILAR_BIN,
          await blobs.getRange(SIMILAR_BIN, entry[0] * 8, count * 8),
        ),
      );
      return Array.from({ length: count }, (_, i) => ({
        doc: docs[words[2 * i]],
        score: words[2 * i + 1] / 10000,
      }));
    },
  };
};

/* --------------------------- topics store ---------------------------- */

/**
 * Reads the topic model for the topic routes. Like the DTM (and tokens.bin), the
 * topic artefact sits on disk and is read on first use, parsed once via
 * parseTopics, and cached for the process — read-only and shared by every
 * request.
 */
export type TopicsStore = {
  /** The parsed topic model, read and cached on first call. */
  model: () => Promise<Topics>;
};

export const createTopicsStore = (blobs: Blobs): TopicsStore => {
  let cached: Promise<Topics> | undefined;
  const load = async (): Promise<Topics> => {
    const [json, bin] = await Promise.all([
      blobs.get(TOPICS_JSON),
      blobs.get(TOPICS_BIN),
    ]);
    if (json === null || bin === null) {
      throw new Error(
        "topic-model artefact is missing (rebuild the artefacts)",
      );
    }
    return parseTopics(json, bin);
  };
  return { model: () => cached ??= load() };
};

/* --------------------------- catalogue lookup -------------------------- */

export const findAuthorEntry = (
  catalogue: CatalogueArtefact,
  authorSlug: string,
): AuthorEntry | undefined =>
  catalogue.authors.find((a) => a.meta.slug === authorSlug);

export const findEditionEntry = (
  work: WorkEntry,
  editionSlug: string,
): EditionEntry | undefined =>
  work.editions.find((e) => e.meta.slug === editionSlug);

/**
 * Every work keyed by its host path `<hostSlug>/<workSlug>` — a single author's
 * slug, or a joint slug ("astell-norris") for a co-authored work. This is the
 * one URL a work lives at; the co-authored work is reached only by its joint
 * host, not under either author.
 */
export const indexHosts = (
  catalogue: CatalogueArtefact,
): Map<string, WorkEntry> => {
  const byHost = new Map<string, WorkEntry>();
  for (const a of catalogue.authors) {
    for (const w of a.works) byHost.set(`${w.meta.hostSlug}/${w.meta.slug}`, w);
  }
  return byHost;
};
