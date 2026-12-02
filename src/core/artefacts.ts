/**
 * The on-disk artefact format: the types describing every derived artefact, the
 * pipeline version that stamps them, the corpus fingerprint used to tell fresh
 * artefacts from stale, and the codec that turns built artefacts into bytes and
 * back (serializeArtefacts and the parse* functions). The builder (builder.ts) produces
 * the in-memory Artefacts and the store (store.ts) consumes the ServeArtefacts;
 * this module is the format authority between them, doing no I/O of its own (the
 * io adapter reads and writes the bytes) and importing neither side.
 *
 * Layout of the artefacts directory:
 *
 *   manifest.json    pipeline version, corpus fingerprint, edition list,
 *                    stats, build warnings
 *   catalogue.json     the Author -> Work -> Edition metadata tree, and per
 *                    edition a section skeleton (the composed section tree
 *                    with titles/breadcrumbs/imported flags) whose nodes carry
 *                    the unit indices of their blocks, not the blocks; this is
 *                    what serves the text and compare routes
 *   vocab.json       the type table: distinct surface forms with document/
 *                    collection frequencies, canonical spellings, form buckets
 *                    and citation-form lemmas
 *   units.json       one row per block (columnar): location, token count,
 *                    offsets into the per-edition text and block files
 *   postings.bin     inverted index over the edited reading text: per surface
 *                    type, (unit, position) pairs as little-endian Uint32. The
 *                    position word's high bit (CAP_BIT) flags an occurrence
 *                    whose first letter was a capital, so a case-sensitive
 *                    search can filter postings without re-reading the text
 *   postings-original.bin
 *                    overlay index (same format/vocab) for searching the
 *                    original text: only the units that carry editorial
 *                    markup, with their original-version token positions
 *   overlay.json     { affectedUnits }: the units the overlay covers, so an
 *                    original search reads them from the overlay instead of
 *                    the (edited) primary
 *   similar.bin      every similarity target's ranked neighbours, precomputed
 *                    from the document-term matrix (TF-IDF over lemmas, one
 *                    row per (edition, section) document; built in memory,
 *                    not written): per target, up to MAX_SIMILAR (document,
 *                    score × 10,000) Uint32 pairs, read by range
 *   similar.json     the similarity index: each document's edition index,
 *                    section path and title, and per target key where its
 *                    rows start in similar.bin and how many there are
 *   topics.bin       the topic model's document-topic matrix: one dense row per
 *                    DTM document of its mix over the K topics (Float32, each row
 *                    summing to 1, or 0 for an empty document). Trained at build
 *                    time (NMF over the DTM); read lazily by the topic routes
 *   topics.json      the topic model's metadata: the topic count K, the document
 *                    row labels (the DTM's documents, in order), and per topic its
 *                    highest-weight lemmas (the topic-term distribution)
 *   tokens.bin       the token stream over the edited reading text: every
 *                    unit's tokens as surface ids (Uint32), in unit order, so
 *                    a unit's run starts after the token counts of the units
 *                    before it. Read by range (collocation windows and
 *                    concordance sort keys)
 *   editions/<author>/<work>/<edition>/
 *     blocks.jsonl   one compiled block per line, in unit order (units.json
 *                    holds byte ranges, so single blocks are read directly)
 *     text.txt       extracted plain text of every unit, "\n"-terminated
 *
 * The invariant everything rests on: text.txt is exactly the output of
 * blockText over blocks.jsonl, every offset in units.json points into it, and
 * tokens.bin holds the tokens the postings' positions count. The pipeline version (extraction + tokenizer) is stamped
 * into the manifest; artefacts from another version are never served.
 *
 * The serve side (serve/tables.ts) reads these lazily, table by table, through
 * the parsers below: the manifest, catalogue, units, and vocab whole (JSON), the
 * postings by byte range per surface (postingsRanges), block content from
 * blocks.jsonl on demand (by byte range per search hit, or a whole edition at a
 * time for the text and compare routes). The text blobs are not read at all
 * (they exist for future corpus analysis and for rebuilding the index).
 */

import type { Reading } from "@earlytexts/corpus/wire";
import type { AuthorMeta, EditionMeta, WorkMeta } from "../types.ts";
import { EXTRACTION_VERSION, TOKENIZER_VERSION } from "./text/mod.ts";

/** Bump when the Vocab schema changes (invalidates built artefacts).
 * 3: the type table is dictionary-driven — per-surface expanded readings replace
 * the single canonical spelling / form bucket / lemma columns. */
export const VOCAB_VERSION = 3;
/**
 * Bump when the *set* of artefacts changes without a vocab/extraction/tokenizer
 * change — adding, removing, or reshaping a derived file — so that an artefacts
 * directory built before the change is treated as stale and rebuilt. The DTM
 * (dtm.bin/dtm.json) landing took this to 1; the topic model (topics.bin/
 * topics.json) to 2; the borrowed-members field on EditionRef to 3; the
 * per-posting resolved-reading column in postings.bin to 4; precomputed
 * similarity (similar.bin/similar.json, replacing dtm.bin/dtm.json) to 5; the
 * pre-rendered reading pages (pages.json, pages/) to 6; the compare routes'
 * per-work entries (pages/works.bin) to 7; the count tables (counts.bin,
 * counts.json, counts-*.json) to 8; one corpus-wide tokens.bin of surface ids
 * (replacing the per-edition (surface, char offset) streams) to 9.
 */
export const ARTEFACT_VERSION = 9;
export const PIPELINE_VERSION =
  `x${EXTRACTION_VERSION}.t${TOKENIZER_VERSION}.v${VOCAB_VERSION}.a${ARTEFACT_VERSION}`;

/**
 * A posting's position word is `position | (capital ? CAP_BIT : 0)`: the low
 * 31 bits are the token's ordinal within its unit, the high bit marks an
 * occurrence whose first letter was a capital (for case-sensitive search).
 * Token ordinals never approach 2^31, so the bit is always free.
 */
export const CAP_BIT = 0x80000000;
export const POSITION_MASK = 0x7fffffff;

/**
 * The stored reading value of a posting whose token sits inside exempting markup
 * (person / place / org / citation / language): it indexes verbatim, never
 * normalised, so its reading is the identity of its own surface rather than any
 * index into the register. A real index never reaches this value (a surface has
 * a handful of readings), so it is a safe sentinel.
 */
export const READING_EXEMPT = 0xffffffff;

/**
 * The reading a stored per-posting reading value denotes for `surfaceId`: the
 * surface's reading at that index, or — for the EXEMPT sentinel — the verbatim
 * identity reading of the surface itself. The single mapping the search and
 * statistics sides share, so a stored index means the same everywhere.
 */
export const readingOf = (
  vocab: Vocab,
  surfaceId: number,
  value: number,
): Reading =>
  value === READING_EXEMPT
    ? [{
      spelling: vocab.surfaces[surfaceId],
      lemma: vocab.surfaces[surfaceId],
    }]
    : vocab.readings[surfaceId][value];

/** An edition's subdirectory under the artefacts root (its on-disk location).
 * Keyed by the primary (host) author so a co-authored work has one location. */
export const editionDir = (ref: EditionRef): string =>
  `editions/${ref.authors[0]}/${ref.work}/${ref.edition}`;

/**
 * The fixed-name artefact files (everything but the per-edition subdirectories).
 * Owned here so the format — names and codec alike — has one authority; the io
 * adapter reads and writes whatever these name without knowing the layout.
 */
export const ARTEFACT_FILES = {
  manifest: "manifest.json",
  catalogue: "catalogue.json",
  vocab: "vocab.json",
  units: "units.json",
  postings: "postings.bin",
  postingsOriginal: "postings-original.bin",
  overlay: "overlay.json",
  tokens: "tokens.bin",
} as const;

/**
 * The similarity artefact files: every target's ranked neighbours, precomputed
 * at build time from the DTM (which is not itself written out; nothing serves
 * it). Kept out of ARTEFACT_FILES: read lazily by `/similar`
 * alone. similar.json holds the document labels and the target index;
 * similar.bin the ranked (document, score) pairs, read by range.
 */
export const SIMILAR_BIN = "similar.bin";
export const SIMILAR_JSON = "similar.json";

/**
 * The topic-model artefact files, kept out of ARTEFACT_FILES for the same reason
 * the similarity files are: they are trained at build time and read lazily by the topic routes
 * (item 4), not loaded into memory at boot. The codec (de)serializes them through
 * parseTopics.
 */
export const TOPICS_BIN = "topics.bin";
export const TOPICS_JSON = "topics.json";

/**
 * The count tables: every edition's word counts, so keywords and the
 * collocation totals sum a scope's editions instead of tallying the whole
 * postings index. counts.json holds the index (`CountsIndex`); counts.bin the
 * vectors, each a run of (group, count) Uint32 pairs sorted by group, read by
 * range. The group labels sit in their own files, since only keywords reads
 * them (collocations has the vocab): lemma groups are the sorted distinct lemma
 * words (`bucketSurfaces`), exact groups the vocab's surfaces.
 */
export const COUNTS_BIN = "counts.bin";
export const COUNTS_JSON = "counts.json";
export const COUNT_LABELS: Record<CountGrouping, string> = {
  lemma: "counts-lemma.json",
  exact: "counts-exact.json",
};

/** What a count groups occurrences under: resolved lemma, or exact surface. */
export type CountGrouping = "lemma" | "exact";

/** A count table: a text version counted at a grouping. */
export type CountKind = `${"edited" | "original"}-${CountGrouping}`;

export const COUNT_KINDS: CountKind[] = [
  "edited-lemma",
  "edited-exact",
  "original-lemma",
  "original-exact",
];

/** A vector's byte range in counts.bin. */
export type CountRange = [offset: number, length: number];

/** The count tables' index (counts.json). */
export type CountsIndex = {
  /** Groups per grouping: the length of a dense vector. */
  groups: Record<CountGrouping, number>;
  /** Edition index -> its (edited) token count, the rate denominator. */
  tokens: number[];
  /**
   * Per kind, edition index -> its vector. An edition with no editorial
   * markup has one text, so its original ranges are its edited ones.
   */
  editions: Record<CountKind, CountRange[]>;
  /** Per kind, the sums over the canonical editions and over all of them. */
  universe: Record<CountKind, { canonical: CountRange; all: CountRange }>;
};

/** The built count tables: the index, its vectors, and the group labels. */
export type Counts = {
  index: CountsIndex;
  bin: Uint32Array;
  labels: Record<CountGrouping, string[]>;
};

/** The serialized artefacts: a relative path -> bytes map (see serializeArtefacts). */
export type ArtefactFiles = Map<string, Uint8Array>;

/* ------------------------------- types ------------------------------- */

export type EditionRef = {
  /** The work's author slugs, in title order — the people who wrote it. */
  authors: string[];
  authorNames: string[]; // surnames, parallel to `authors`, for display
  /** The work's identity slug for paths/URLs (joint, e.g. "astell-norris", for
   * a co-authored work). Not itself an author. */
  hostSlug: string;
  work: string;
  workBreadcrumb: string;
  edition: string; // a year slug
  /** Whether this is the work's canonical edition (the default search scope). */
  canonical: boolean;
  /** Indices (into the manifest's edition list) of the editions spliced into
   * this one as borrowed children, transitively — so scoping to a composite
   * edition can reach the borrowed works, whose units carry their own
   * editions. Empty for a non-composite edition. */
  members: number[];
};

export type CorpusScan = {
  /** Number of .mit files in the corpus. */
  files: number;
  /** Most recent modification time (ms since epoch). */
  modified: number;
};

export type Manifest = {
  pipelineVersion: string;
  builtAt: string;
  corpus: CorpusScan;
  stats: {
    authors: number;
    works: number;
    editions: number;
    units: number;
    tokens: number;
    surfaces: number;
    /** Distinct spelling words across every reading (the SPELLING bucket space). */
    spellings: number;
    /** Distinct lemma words across every reading (the FORM/LEMMA bucket space). */
    lemmas: number;
  };
  /** Distinct edition slugs across the catalogue (for filter UIs). */
  editionSlugs: string[];
  /** Every edition, in catalogue order; units.edition indexes into this. */
  editions: EditionRef[];
  warnings: string[];
};

/* ------------------------------ catalogue ------------------------------ */

/**
 * One node of an edition's section skeleton: a section's place and metadata,
 * plus the unit indices of its own blocks (in reading order). Block content
 * is not stored here — it is read from blocks.jsonl on demand. Borrowed
 * children (composite editions) resolve transparently: every block has one
 * unit, under the edition that owns its text, so a unit index addresses the
 * right blocks.jsonl wherever the section appears.
 */
export type SkeletonSection = {
  slug: string;
  path: string[];
  title: string;
  breadcrumb: string;
  imported: boolean;
  /** Author slugs of this section (cascaded), for per-section attribution. */
  authors: string[];
  /** Unit indices of this section's own blocks, in order. */
  units: number[];
  children: SkeletonSection[];
};

export type EditionEntry = {
  meta: EditionMeta;
  /** Unit indices of the edition's own (title) blocks. */
  units: number[];
  sections: SkeletonSection[];
};

export type WorkEntry = {
  meta: WorkMeta;
  editions: EditionEntry[];
};

export type AuthorEntry = {
  meta: AuthorMeta;
  works: WorkEntry[];
};

/** The metadata tree and per-edition skeletons; serves text and compare. */
export type CatalogueArtefact = {
  authors: AuthorEntry[];
  /** Distinct edition slugs across the catalogue (for filter UIs). */
  editionSlugs: string[];
};

/**
 * The type table. Surface forms are the distinct case-folded printed spellings
 * in the corpus, lexicographically sorted (so prefix queries can binary search).
 * Each surface carries its dictionary READINGS — the ways it can be read, from
 * the compiled register (`catalogue/dictionary.json`), or a single identity
 * reading `[[{surface, surface}]]` when the surface is unregistered (best-effort
 * until backfill completes). A reading is a sequence of words (more than one for
 * a contraction, `'tis` → "it is"), each with a modern SPELLING and a citation
 * LEMMA. The two search levels above `exact` and every lemma-keyed statistic
 * derive from these, so the computer holds no spelling or stemming heuristics of
 * its own — the register is the single source of truth.
 *
 * The distinct spelling- and lemma-word bucket tables (and the surface sets that
 * share each) are derived from `readings` at load (see bucketSurfaces), not
 * stored. Each posting names, by index into its surface's `readings`, the
 * reading that occurrence resolved to (or the EXEMPT sentinel), so `readingOf`
 * recovers the words of any single occurrence.
 */
export type Vocab = {
  surfaces: string[];
  /** surface index -> its readings, default first (identity when unregistered) */
  readings: Reading[][];
  /** number of units containing each surface */
  df: number[];
  /** total occurrences of each surface */
  cf: number[];
};

/** One row per block of every edition, as parallel (columnar) arrays. */
export type UnitTable = {
  /** index into manifest.editions */
  edition: number[];
  /** "/"-joined section slugs; "" for an edition's own (title) blocks */
  sectionPath: string[];
  sectionTitle: string[];
  blockId: string[];
  /** 1 for title/subtitle blocks (weighted in ranking) */
  isTitle: number[];
  tokenCount: number[];
  /** character range in the edition's text.txt */
  blobOffset: number[];
  blobLength: number[];
  /** byte range of the block's line in the edition's blocks.jsonl */
  byteOffset: number[];
  byteLength: number[];
};

export type Postings = {
  /** surface index -> first pair index; length = surfaces + 1 */
  offsets: Uint32Array;
  /** flat (unit, position) pairs, grouped by surface; position carries CAP_BIT */
  pairs: Uint32Array;
  /** the resolved reading of each posting (index into the surface's readings,
   * or READING_EXEMPT), parallel to `pairs` at half its length */
  readings: Uint32Array;
};

/** One surface's slice of a postings file: its (unit, position) pairs and the
 * resolved reading of each, as in Postings but for that surface alone. */
export type SurfacePostings = {
  pairs: Uint32Array;
  readings: Uint32Array;
};

/**
 * Serve-time access to a postings file. Queries read only the surfaces they
 * expand to (by byte range where the store allows); nothing on the serve path
 * reads the whole index (the corpus-wide tallies are the count tables).
 */
export type PostingsIndex = {
  /** The postings of each surface id, in the order given. */
  surfaces: (ids: number[]) => Promise<SurfacePostings[]>;
};

/**
 * One row of the DTM: a document is all the units sharing an (edition, section)
 * pair, so a row addresses a section as it appears in one edition. `edition`
 * indexes into manifest.editions; `sectionPath` is the unit's sectionPath ("" for
 * an edition's own title blocks), matching UnitTable.sectionPath.
 */
export type DocRef = {
  edition: number;
  sectionPath: string;
};

/** A similarity document: its DTM row's (edition, section) and section title. */
export type SimilarDoc = DocRef & { title: string };

/**
 * Every similarity target's ranking, precomputed by the build. `targets` maps a
 * target's key (`similarKey`) to where its rows start in `pairs` (counted in
 * rows) and how many there are; a target with no indexed text has no entry.
 * Each row is two words: the result item's first document (an index into
 * `docs`) and its score × 10,000 (scores are rounded to four places).
 */
export type Similarity = {
  docs: SimilarDoc[];
  targets: Record<string, [start: number, count: number]>;
  pairs: Uint32Array;
};

/** The similarity index (similar.json): everything but the ranked rows. */
export type SimilarIndex = Omit<Similarity, "pairs">;

/**
 * The document-term matrix in compressed sparse row (CSR) form: rows are the
 * `docs`, columns the `lemmas`, values L2-normalised TF-IDF weights (so cosine
 * similarity between two rows is their dot product). `rowPtr` has length
 * docs+1; row d's entries are `cols[rowPtr[d]..rowPtr[d+1]]` with weights
 * `vals[...]`, columns ascending. The substrate for items 3 (similarity) and 4
 * (topics); no route reads it yet.
 */
export type Dtm = {
  docs: DocRef[];
  /** Column labels: the citation-form lemmas present in the edited text. */
  lemmas: string[];
  /** Row offsets into cols/vals; length docs.length + 1. */
  rowPtr: Uint32Array;
  /** Column (lemma) id of each non-zero, grouped by row, ascending within a row. */
  cols: Uint32Array;
  /** L2-normalised TF-IDF weight of each non-zero, parallel to cols. */
  vals: Float32Array;
};

/** One lemma of a topic's term distribution: the lemma and its weight in [0, 1]. */
export type TopicTerm = {
  lemma: string;
  /** The lemma's share of the topic's mass (the normalised NMF factor). */
  weight: number;
};

/**
 * An unsupervised topic model over the DTM (item 4 of the roadmap), trained by
 * NMF: the document-term matrix V factors as V ≈ W·H, with W the document-topic
 * matrix (`mix`, one row per DTM document, summing to 1) and H the topic-term
 * matrix (summarised here as each topic's highest-weight `terms`). `docs` runs
 * parallel to the DTM's docs (same order), so a document's mix and its DTM row
 * share an index. No factor is exposed raw on the wire — the routes report topic
 * labels, top terms, and per-target mixes, the same opacity as the vectors.
 */
export type Topics = {
  /** Number of topics K. */
  k: number;
  /** Row labels of `mix`, identical in order to the DTM's docs. */
  docs: DocRef[];
  /** Per topic, its highest-weight lemmas (descending); length k. */
  terms: TopicTerm[][];
  /**
   * Document-topic mixes, row-major `docs.length` × k: row d's weight for topic
   * t is `mix[d * k + t]`. Each row sums to 1 (a mix over topics), or to 0 for a
   * document with no indexed text.
   */
  mix: Float32Array;
};

export type BuiltEdition = EditionRef & {
  text: string;
  /** Encoded JSON lines (each ending "\n"), one per unit of this edition. */
  blockLines: Uint8Array[];
};

export type Artefacts = {
  manifest: Manifest;
  catalogue: CatalogueArtefact;
  vocab: Vocab;
  units: UnitTable;
  postings: Postings;
  /** Original-text overlay for the units in `affectedUnits`. */
  overlayPostings: Postings;
  /** Unit indices that carry editorial markup, ascending. */
  affectedUnits: number[];
  editions: BuiltEdition[];
  /** Every unit's tokens as surface ids, in unit order (tokens.bin). */
  tokens: Uint32Array;
  /** Document-term matrix (TF-IDF), the substrate for similarity and topics. */
  dtm: Dtm;
  /** Every similarity target's ranked neighbours, from the DTM. */
  similarity: Similarity;
  /** Topic model (NMF over the DTM): topic-term and document-topic factors. */
  topics: Topics;
  /** Every edition's word counts, for keywords and the collocation totals. */
  counts: Counts;
};

/**
 * What the reading routes need beyond the catalogue: the edition list and the
 * unit table, to find a block's edition file and its line or byte range.
 */
export type ReadingTables = {
  manifest: Manifest;
  units: UnitTable;
  /** edition index -> its unit indices, in blocks.jsonl line order */
  editionUnits: number[][];
};

/** Everything the analysis routes (search and the statistics) read. */
export type ServeArtefacts = ReadingTables & {
  vocab: Vocab;
  postings: PostingsIndex;
  /** Original-text overlay (see Artefacts); empty when nothing is edited. */
  overlayPostings: PostingsIndex;
  /** Units the overlay covers — read from it, not `postings`, for original. */
  affectedUnits: Set<number>;
  /** distinct spelling words across every reading, sorted (query lookup) */
  spellings: string[];
  /** distinct lemma words across every reading, sorted (query lookup) */
  lemmas: string[];
  /** spelling index -> surfaces some reading of which has that spelling word */
  spellingSurfaces: number[][];
  /** lemma index -> surfaces some reading of which has that lemma word */
  lemmaSurfaces: number[][];
};

/* ----------------------------- freshness ----------------------------- */

/**
 * Whether a manifest describes artefacts built by this pipeline version from a
 * corpus matching `scan`. Pure: the manifest read (and the "no manifest" case)
 * live in the io adapter, which passes what it found here for the decision.
 */
export const isFresh = (manifest: Manifest, scan: CorpusScan): boolean =>
  manifest.pipelineVersion === PIPELINE_VERSION &&
  manifest.corpus.files === scan.files &&
  manifest.corpus.modified === scan.modified;

/* ------------------------------- codec ------------------------------- */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const concat = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

const asBytes = (array: Uint32Array | Float32Array): Uint8Array =>
  new Uint8Array(array.buffer, array.byteOffset, array.byteLength);

const postingsBytes = (postings: Postings): Uint8Array =>
  concat([
    asBytes(postings.offsets),
    asBytes(postings.pairs),
    asBytes(postings.readings),
  ]);

/**
 * Serialize built artefacts to a relative-path -> bytes map: the in-memory
 * tables become exactly the bytes the io adapter writes to disk, with no
 * filesystem concerns here. The per-edition files live under editionDir(); the
 * fixed tables under ARTEFACT_FILES. The inverse is the parse* family.
 */
export const serializeArtefacts = (artefacts: Artefacts): ArtefactFiles => {
  const files: ArtefactFiles = new Map();
  for (const edition of artefacts.editions) {
    const subdir = editionDir(edition);
    files.set(`${subdir}/blocks.jsonl`, concat(edition.blockLines));
    files.set(`${subdir}/text.txt`, encoder.encode(edition.text));
  }
  files.set(ARTEFACT_FILES.tokens, asBytes(artefacts.tokens));
  files.set(ARTEFACT_FILES.postings, postingsBytes(artefacts.postings));
  files.set(
    ARTEFACT_FILES.postingsOriginal,
    postingsBytes(artefacts.overlayPostings),
  );
  const json = (value: unknown, pretty = false): Uint8Array =>
    encoder.encode(JSON.stringify(value, null, pretty ? 2 : undefined));
  const { similarity } = artefacts;
  files.set(SIMILAR_BIN, asBytes(similarity.pairs));
  files.set(
    SIMILAR_JSON,
    json({ docs: similarity.docs, targets: similarity.targets }),
  );
  const { counts } = artefacts;
  files.set(COUNTS_BIN, asBytes(counts.bin));
  files.set(COUNTS_JSON, json(counts.index));
  for (const grouping of ["lemma", "exact"] as const) {
    files.set(COUNT_LABELS[grouping], json(counts.labels[grouping]));
  }
  const { topics } = artefacts;
  files.set(TOPICS_BIN, asBytes(topics.mix));
  files.set(
    TOPICS_JSON,
    json({ k: topics.k, docs: topics.docs, terms: topics.terms }),
  );
  files.set(
    ARTEFACT_FILES.overlay,
    json({ affectedUnits: artefacts.affectedUnits }),
  );
  files.set(ARTEFACT_FILES.catalogue, json(artefacts.catalogue));
  files.set(ARTEFACT_FILES.vocab, json(artefacts.vocab));
  files.set(ARTEFACT_FILES.units, json(artefacts.units));
  files.set(ARTEFACT_FILES.manifest, json(artefacts.manifest, true));
  return files;
};

/** A Uint32 view over `bytes`, copied first if they are not 4-byte aligned. */
export const uint32s = (bytes: Uint8Array): Uint32Array =>
  bytes.byteOffset % 4 === 0
    ? new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length >>> 2)
    : new Uint32Array(bytes.slice().buffer);

/**
 * The number of Uint32 words at the head of a postings file: the offsets table,
 * one per surface plus a closing total (`split` = surfaces + 1). Reading just
 * these bytes is enough to locate any surface's postings (postingsRanges).
 */
export const postingsSplit = (vocab: Vocab): number =>
  vocab.surfaces.length + 1;

/**
 * Where one surface's postings sit in a postings file, given its offsets table:
 * the byte range of its (unit, position) pairs and of its reading column. The
 * file is the offsets, then every pair (grouped by surface), then every
 * reading, all little-endian Uint32 — so both ranges are contiguous.
 */
export const postingsRanges = (
  offsets: Uint32Array,
  id: number,
): {
  count: number;
  pairs: { offset: number; length: number };
  readings: { offset: number; length: number };
} => {
  const split = offsets.length;
  const total = offsets[split - 1];
  const first = offsets[id];
  const count = offsets[id + 1] - first;
  return {
    count,
    pairs: { offset: (split + first * 2) * 4, length: count * 8 },
    readings: { offset: (split + total * 2 + first) * 4, length: count * 4 },
  };
};

/** Parse a whole postings file into its three columns. */
export const parsePostings = (bytes: Uint8Array, split: number): Postings => {
  const all = uint32s(bytes);
  const total = all[split - 1]; // offsets[surfaces] = posting count
  return {
    offsets: all.subarray(0, split),
    pairs: all.subarray(split, split + total * 2),
    readings: all.subarray(split + total * 2, split + total * 3),
  };
};

/** The postings of each surface id, sliced from a whole in-memory index. */
export const slicePostings = (
  postings: Postings,
  ids: number[],
): SurfacePostings[] =>
  ids.map((id) => {
    const first = postings.offsets[id];
    const end = postings.offsets[id + 1];
    return {
      pairs: postings.pairs.subarray(first * 2, end * 2),
      readings: postings.readings.subarray(first, end),
    };
  });

/**
 * Parse the manifest, refusing artefacts from another pipeline version: the
 * one check that guards every other table, since they were all built together.
 */
export const parseManifest = (text: string): Manifest => {
  const manifest = JSON.parse(text) as Manifest;
  if (manifest.pipelineVersion !== PIPELINE_VERSION) {
    throw new Error(
      `artefacts were built by pipeline ${manifest.pipelineVersion}; ` +
        `this is ${PIPELINE_VERSION}`,
    );
  }
  return manifest;
};

/**
 * Each edition's unit indices, in blocks.jsonl line order. Units are written to
 * each edition's blocks.jsonl in units.edition order, so grouping them in table
 * order yields line order.
 */
export const groupEditionUnits = (
  manifest: Manifest,
  units: UnitTable,
): number[][] => {
  const editionUnits: number[][] = manifest.editions.map(() => []);
  for (let unit = 0; unit < units.edition.length; unit++) {
    editionUnits[units.edition[unit]].push(unit);
  }
  return editionUnits;
};

/**
 * The two search-level bucket tables, derived from the per-surface readings:
 * the sorted distinct spelling words and lemma words, and — for each — the
 * surfaces some reading of which uses it (so a query word expands to every
 * surface it could be a reading of). A surface is listed once per bucket even
 * when several of its readings share the word.
 */
export const bucketSurfaces = (
  vocab: Vocab,
): {
  spellings: string[];
  lemmas: string[];
  spellingSurfaces: number[][];
  lemmaSurfaces: number[][];
} => {
  const spellingsOf = new Map<string, Set<number>>();
  const lemmasOf = new Map<string, Set<number>>();
  const add = (map: Map<string, Set<number>>, word: string, id: number) => {
    const surfaces = map.get(word);
    if (surfaces === undefined) map.set(word, new Set([id]));
    else surfaces.add(id);
  };
  for (let id = 0; id < vocab.surfaces.length; id++) {
    for (const reading of vocab.readings[id]) {
      for (const word of reading) {
        add(spellingsOf, word.spelling, id);
        add(lemmasOf, word.lemma, id);
      }
    }
  }
  const table = (map: Map<string, Set<number>>) => {
    const words = [...map.keys()].sort();
    return {
      words,
      surfaces: words.map((word) => [...map.get(word)!].sort((a, b) => a - b)),
    };
  };
  const spelling = table(spellingsOf);
  const lemma = table(lemmasOf);
  return {
    spellings: spelling.words,
    lemmas: lemma.words,
    spellingSurfaces: spelling.surfaces,
    lemmaSurfaces: lemma.surfaces,
  };
};

/**
 * Reconstruct the topic model from its two files (the bytes of topics.json and
 * topics.bin). The inverse of the topics half of serializeArtefacts. Read lazily
 * by the topic routes. The Float32 view borrows `bin`'s buffer, so
 * it must be 4-byte aligned (a whole-file read is).
 */
export const parseTopics = (json: Uint8Array, bin: Uint8Array): Topics => {
  const meta = JSON.parse(decoder.decode(json)) as {
    k: number;
    docs: DocRef[];
    terms: TopicTerm[][];
  };
  return {
    k: meta.k,
    docs: meta.docs,
    terms: meta.terms,
    mix: new Float32Array(
      bin.buffer,
      bin.byteOffset,
      meta.docs.length * meta.k,
    ),
  };
};
