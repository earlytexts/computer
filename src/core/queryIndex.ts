/**
 * The query index: what search (and frequency, concordance, collocations) read
 * to turn a query word into its occurrences, without the vocabulary. The
 * format the build writes (build/queryIndex.ts) and the serve side reads
 * (serve/queryIndex.ts).
 *
 *   dictionary.json        the shard count and offsets, and the printed
 *                          multi-word surfaces (the fused units `parseQuery`
 *                          joins a query's words into)
 *   dictionary.bin         the dictionary, in shards: each a JSON object of
 *                          key → `DictionaryEntry`, a key's shard given by
 *                          `shardOf`. Keys are printed surfaces, spelling
 *                          keys and lemma keys (one string can be all three)
 *   postings-exact.bin     per surface, its occurrences in the edited text
 *   postings-spelling.bin  per spelling key, the occurrences of every surface
 *                          some reading of which has that spelling (a
 *                          multi-word key: that whole reading), merged
 *   postings-lemma.bin     the same per lemma key
 *   postings-original.bin  the overlay: the same three kinds of list over the
 *                          original text of the units with editorial markup
 *
 * A list is (unit, position) Uint32 pairs sorted by unit, then position. The
 * position word carries CAP_BIT (the occurrence was capitalised) and, in the
 * merged lists, RESOLVED_BIT: that occurrence's resolved reading is the key
 * (has it as a word's spelling or lemma, or as its whole reading for a
 * multi-word key). So a query word at any level is one dictionary lookup (two
 * when it is folded to another key) and one list read, and the narrow
 * (`resolved`) net is a bit test.
 */

import { CAP_BIT } from "./artefacts.ts";

export const DICTIONARY_JSON = "dictionary.json";
export const DICTIONARY_BIN = "dictionary.bin";

/** The levels a list is kept at: a surface's own, or a merged bucket's. */
export type ListLevel = "exact" | "spelling" | "lemma";

export const POSTINGS_FILES: Record<ListLevel, string> = {
  exact: "postings-exact.bin",
  spelling: "postings-spelling.bin",
  lemma: "postings-lemma.bin",
};
export const POSTINGS_ORIGINAL = "postings-original.bin";

/** In a merged list's position word: the occurrence resolved to the key. */
export const RESOLVED_BIT = 0x40000000;
/** The position itself, below the two flag bits. */
export const POSITION_BITS = 0x3fffffff;
export { CAP_BIT };

/**
 * A key's list at one level: its byte range in that level's file, then its
 * byte range in the overlay file (length 0 when the overlay has none).
 */
export type ListRef = [
  offset: number,
  length: number,
  originalOffset: number,
  originalLength: number,
];

/** A merged list, and the surfaces it merges (collocations need their ids). */
export type Bucket = { list: ListRef; members: number[] };

/** What the dictionary knows about one string. */
export type DictionaryEntry = {
  /**
   * As a printed surface: its id (its index in the sorted surfaces), then the
   * spelling and lemma of its default reading's first word, then of the whole
   * default reading (the same for a one-word reading).
   */
  surface?: [
    id: number,
    spelling: string,
    lemma: string,
    wholeSpelling: string,
    wholeLemma: string,
  ];
  /** As a printed surface: its own occurrences. */
  exact?: ListRef;
  /** As a spelling key. */
  spelling?: Bucket;
  /** As a lemma key. */
  lemma?: Bucket;
};

/** The dictionary's index (dictionary.json). */
export type DictionaryIndex = {
  /** Shard s is bytes offsets[s]..offsets[s + 1] of dictionary.bin. */
  offsets: number[];
  /** The printed multi-word surfaces. */
  multiword: string[];
};

/** Read access to the query index (serve/queryIndex.ts implements it). */
export type QueryIndexReader = {
  /** A key's dictionary entry, or undefined when the key is unknown. */
  entry: (key: string) => Promise<DictionaryEntry | undefined>;
  /** The printed multi-word surfaces, and the most words any of them has. */
  multiword: () => Promise<{ surfaces: Set<string>; longest: number }>;
  /** A list's (unit, position) pairs, in the edited text or the overlay. */
  list: (
    level: ListLevel,
    ref: ListRef,
    version: "edited" | "original",
  ) => Promise<Uint32Array>;
};

/** The shard a key lives in: FNV-1a over its UTF-16 code units. */
export const shardOf = (key: string, shards: number): number => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % shards;
};
