/**
 * The public API of the text engine: the pure functions (extraction, highlight
 * injection, tokenization and the spelling/form/lemma type layers, search, diff,
 * edition comparison, concordance) that the build and serve sides are allowed to
 * use. `build/` and `serve/` import only from here; the individual `text/*.ts`
 * leaves are internal to the engine.
 *
 * This is the seam over `text/`: a stable, pure surface to characterize the
 * engine through, so the algorithmic leaves below it (the stemmer, the Myers
 * diff, the extraction/offset traversal) can be refactored freely behind it.
 * Direct characterization tests still reach into the leaves by design — this is
 * the contract for production code, not a wall against the engine's own tests.
 */

/* extraction & tokenization (markit's, re-exported as the engine's seam) */
export { extractText, highlight, tokenize } from "@earlytexts/markit";

/* the pipeline version stamp & block shaping */
export {
  EXTRACTION_VERSION,
  hasEditorial,
  resolveBlock,
  TOKENIZER_VERSION,
} from "./text.ts";
export type { HighlightRange } from "./text.ts";

/* dictionary readings (per-occurrence spelling/lemma resolution) */
export { EXEMPT, resolveTokenReadings, surfaceReadings } from "./readings.ts";

/* search */
export {
  matchRanges,
  occurrences,
  parseQuery,
  scopeEditions,
  search,
  wordList,
} from "./search.ts";
export type {
  MatchLevel,
  SearchHit,
  SearchOptions,
  WordList,
} from "./search.ts";

/* keyness (statistical over-representation) */
export { keyness } from "./keywords.ts";
export type {
  KeyMode,
  KeynessCounts,
  KeynessOptions,
  KeynessRow,
} from "./keywords.ts";

/* collocations (positional co-occurrence) */
export { collocations } from "./collocations.ts";
export type {
  CollocationCounts,
  CollocationGroups,
  CollocationOptions,
  CollocationResult,
  CollocationRow,
} from "./collocations.ts";

/* similarity (cosine over the TF-IDF document vectors) */
export {
  MAX_SIMILAR,
  resolveTargetEdition,
  similar,
  similarCandidates,
  similarKey,
  targetDocs,
} from "./similar.ts";
export type { SimilarOptions, SimilarRow } from "./similar.ts";

/* topic models (aggregating the NMF document-topic mix) */
export { aggregateMix } from "./topics.ts";

/* diff, edition comparison, concordance */
export { diffBlocks, diffToBlocks } from "./diff.ts";
export { alignSections, findSectionByKey } from "./compare.ts";
export type { AlignedSection, SectionNode } from "./compare.ts";
export { compareKeys, lineParts, recordKey } from "./concordance.ts";
export type { Sort } from "./concordance.ts";
