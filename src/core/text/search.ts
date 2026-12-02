/**
 * Full-text search over the built artefacts (see artefacts.ts).
 *
 * The searchable unit is a single block (paragraph, footnote, or title), so
 * results link straight to the matching text. The whole query is matched as
 * one phrase — its words must appear consecutively, in order — without the
 * reader having to quote it (boolean and prefix queries are deliberately left
 * for later). Two independent options control matching:
 *
 *   - match: which type level each query word is expanded over (see the
 *     reading buckets in readings.ts). `exact` matches the surface as written
 *     ("enquiry" vs "inquiry", "causes" vs "cause" stay distinct); `spelling`
 *     unites old and modern spellings of the same form ("encrease"/"increase",
 *     but "increase" still distinct from "increases"); `form` (the default)
 *     additionally unites inflections ("connection between cause" matches
 *     "connexion betwixt causes").
 *   - caseSensitive: off (default) ignores case; on requires each word's
 *     initial capitalisation to agree with the text (so "Hume" skips lowercase
 *     "hume"). Resolved from a capitalisation bit on every posting (CAP_BIT),
 *     so it stays a pure in-memory filter — no per-hit text reads.
 *
 * A query word is looked up in the query index's dictionary (see
 * queryIndex.ts) and folded, as the corpus was, to its key at the chosen level:
 * its own surface for `exact`, else its default reading's spelling or lemma.
 * The key's list holds the occurrences of every surface sharing that bucket,
 * merged and sorted, each flagged with its capitalisation and whether it
 * resolved to the key — so case and the narrow net are bit tests, and phrase
 * matching walks sorted lists. Results can be filtered by author,
 * work, and edition; a work filter scopes by containment, reaching the
 * editions borrowed into a composite edition (see `scopeEditions`).
 *
 * Hits are ranked by BM25 (the `score` field, deliberately opaque — only the
 * ordering it imposes is part of the contract). The whole query is one phrase,
 * so it acts as a single term: its document frequency is the number of units it
 * occurs in, and its term frequency in a unit is the count of phrase
 * occurrences there. BM25 saturates that term frequency (a fifth occurrence
 * adds far less than the first) and normalises by the unit's length against the
 * corpus average (the per-unit token counts in units.bin), so a short block
 * full of the phrase outranks a long one that merely contains it. The phrase's
 * IDF is constant across all of one query's hits, so it never changes their
 * order; it is folded in only to keep the score a well-formed BM25 value. Title
 * blocks keep a fixed weight multiplier, as before.
 *
 * Matched token positions are converted back to character ranges in a block's
 * extracted text by `matchRanges`, for highlighting via markit's `highlight`.
 */

import {
  type Block,
  tokenize,
  type Version as TextVersion,
  wordPattern,
} from "@earlytexts/markit";
import { fold, possessiveBase } from "@earlytexts/corpus/wire";
import type { EditionRef, ServeArtefacts } from "../artefacts.ts";
import {
  CAP_BIT,
  type ListLevel,
  type ListRef,
  POSITION_BITS,
  type QueryIndexReader,
  RESOLVED_BIT,
} from "../queryIndex.ts";
import type { HighlightRange } from "./text.ts";
import type { MatchLevel, Version } from "../../types.ts";

export type { MatchLevel };

export type SearchOptions = {
  /** Which type level each query word is expanded over. */
  match: MatchLevel;
  /** Require each query word's initial capitalisation to agree with the text. */
  caseSensitive: boolean;
  /**
   * How wide the spelling/form net is cast over ambiguity and exemptions.
   * `false` (wide, the default) matches every occurrence of any surface that
   * *could* read as the query — recall-first, ignoring how each occurrence
   * resolved. `true` (narrow) matches only occurrences whose resolved reading is
   * the query — honouring `[w:]` markup, edition overrides, and exemptions
   * (an exempt occurrence matches only its verbatim form). No effect on `exact`.
   */
  resolved: boolean;
};

export const DEFAULT_OPTIONS: SearchOptions = {
  match: "form",
  caseSensitive: false,
  resolved: false,
};

/** One word of the phrase: its case-folded surface and whether it was typed
 * with a leading capital (consulted only when caseSensitive). */
export type QueryWord = { surface: string; capital: boolean };

/**
 * Split a query into its words, in order; the whole sequence is the phrase.
 * The query segments the way the corpus text tokenizes: markit's word alphabet
 * splits it, and then any run of whitespace-separated words whose space-joined
 * fold is a printed multi-word surface (a `~`-fused unit like "a priori",
 * greedily longest-first) is one word — so the phrase form of a fused unit
 * matches its single token. A run that is no printed unit stays word-by-word.
 */
export const parseQuery = async (
  artefacts: ServeArtefacts,
  q: string,
): Promise<QueryWord[]> => {
  const words = [...q.matchAll(wordPattern)].map((match) => ({
    // A pasted U+00A0 (extracted text's non-breaking space) joins like `~` in
    // a source text; the surface normalises it to the plain-space form.
    surface: fold(match[0].replaceAll("\u00A0", " ")),
    capital: isCapital(q[match.index]),
    start: match.index,
    end: match.index + match[0].length,
  }));
  const units = await artefacts.index.multiword();
  const out: QueryWord[] = [];
  let i = 0;
  while (i < words.length) {
    let taken = 1;
    for (let len = Math.min(units.longest, words.length - i); len >= 2; len--) {
      const run = words.slice(i, i + len);
      const adjacent = run.slice(1).every((word, j) =>
        /^\s+$/.test(q.slice(run[j].end, word.start))
      );
      if (!adjacent) continue;
      const joined = run.map((word) => word.surface).join(" ");
      if (units.surfaces.has(joined)) {
        out.push({ surface: joined, capital: run[0].capital });
        taken = len;
        break;
      }
    }
    if (taken === 1) {
      out.push({ surface: words[i].surface, capital: words[i].capital });
    }
    i += taken;
  }
  return out;
};

const isCapital = (first: string): boolean =>
  first !== first.toLowerCase() && first === first.toUpperCase();

/* --------------------------- vocabulary lookup ------------------------ */

/** A query word's list: its level, the list (none when the key is unknown),
 * and the surfaces it covers. */
export type WordList = { level: ListLevel; ref?: ListRef; members: number[] };

/** The list for one query word at the chosen level: the word's own surface
 * (`exact`), or the bucket of its folded spelling (`spelling`) or lemma
 * (`form`) — the wide candidate set, whose occurrences carry the narrow net's
 * verdict. */
export const wordList = async (
  index: QueryIndexReader,
  surface: string,
  match: MatchLevel,
): Promise<WordList> => {
  if (match === "exact") {
    const entry = await index.entry(surface);
    return {
      level: "exact",
      ref: entry?.exact,
      members: entry?.surface === undefined ? [] : [entry.surface[0]],
    };
  }
  const words = await bucketWords(index, surface);
  const level = match === "spelling" ? "spelling" : "lemma";
  const bucket = (await index.entry(words[level]))?.[level];
  return { level, ref: bucket?.list, members: bucket?.members ?? [] };
};

/** The query word's bucket words — the spelling and lemma of its own default
 * reading, so a query folds through the register the same way the corpus did:
 * its first word's for a one-word surface (so either half of a contraction
 * finds it), the whole reading's for a fused multi-word query ("a priori").
 * Identity (the word itself) when the query is not a printed surface, so a
 * modern spelling still finds its archaic variants. */
const bucketWords = async (
  index: QueryIndexReader,
  surface: string,
): Promise<{ spelling: string; lemma: string }> => {
  const found = (await index.entry(surface))?.surface;
  if (found === undefined) return possessiveBucket(index, surface);
  const [, spelling, lemma, wholeSpelling, wholeLemma] = found;
  return surface.includes(" ")
    ? { spelling: wholeSpelling, lemma: wholeLemma }
    : { spelling, lemma };
};

/** Bucket words for a query that is no printed surface: the possessive rule
 * when it is `base + 's` and the base *is* a printed surface — the base's
 * default lemma, the clitic kept on the spelling — so a form query for
 * `bishop's` reaches `bishop` even where the possessive itself never occurs;
 * else identity, so a modern spelling still finds its archaic variants. (A
 * possessive that occurs is already a surface, resolved by `bucketWords`.) */
const possessiveBucket = async (
  index: QueryIndexReader,
  surface: string,
): Promise<{ spelling: string; lemma: string }> => {
  const base = possessiveBase(surface);
  if (base !== undefined) {
    const found = (await index.entry(base))?.surface;
    if (found !== undefined) {
      return {
        spelling: found[3] + surface.slice(base.length),
        lemma: found[4],
      };
    }
  }
  return { spelling: surface, lemma: surface };
};

/* ------------------------------ postings ------------------------------ */

/** Occurrences as (unit, position) pairs, sorted by unit then position. */
type Slot = Uint32Array;

const EMPTY: Slot = new Uint32Array(0);

/**
 * One query word's occurrences in the requested version, as a slot. The
 * primary lists are the edited reading text; for `original` the units that
 * carry editorial markup come from the overlay instead (with original-version
 * positions), so phrase matching stays consistent within every unit.
 */
const slotPostings = async (
  artefacts: ServeArtefacts,
  word: QueryWord,
  options: SearchOptions,
  version: Version,
): Promise<Slot> => {
  const { index, affectedUnits } = artefacts;
  const { level, ref } = await wordList(index, word.surface, options.match);
  if (ref === undefined) return EMPTY;
  const keep = keeper(
    options.caseSensitive ? word.capital : undefined,
    // `exact` is already verbatim; its lists carry no narrow verdict.
    options.resolved && level !== "exact",
  );
  if (version !== "original") {
    return filterList(await index.list(level, ref, "edited"), keep);
  }
  const [primary, overlay] = await Promise.all([
    index.list(level, ref, "edited"),
    index.list(level, ref, "original"),
  ]);
  return mergeSlots(
    filterList(primary, keep, affectedUnits),
    filterList(overlay, keep),
  );
};

/** Which occurrences a word keeps: their capital flag must agree (when
 * `requireCapital` is set), and for the narrow net they must have resolved to
 * the key. */
const keeper =
  (requireCapital: boolean | undefined, narrow: boolean) =>
  (word: number): boolean =>
    (requireCapital === undefined || (word >= CAP_BIT) === requireCapital) &&
    (!narrow || (word & RESOLVED_BIT) !== 0);

/** A list's kept occurrences, outside `skip`, with the flags masked off. */
const filterList = (
  list: Uint32Array,
  keep: (word: number) => boolean,
  skip?: Set<number>,
): Slot => {
  const out = new Uint32Array(list.length);
  let n = 0;
  for (let i = 0; i < list.length; i += 2) {
    if (skip?.has(list[i]) || !keep(list[i + 1])) continue;
    out[n++] = list[i];
    out[n++] = list[i + 1] & POSITION_BITS;
  }
  return out.subarray(0, n);
};

/** Two sorted slots as one. */
const mergeSlots = (a: Slot, b: Slot): Slot => {
  const out = new Uint32Array(a.length + b.length);
  let i = 0;
  let j = 0;
  let n = 0;
  while (i < a.length || j < b.length) {
    const takeA = j >= b.length ||
      (i < a.length && compare(a[i], a[i + 1], b[j], b[j + 1]) < 0);
    const [from, at] = takeA ? [a, i] : [b, j];
    out[n++] = from[at];
    out[n++] = from[at + 1];
    if (takeA) i += 2;
    else j += 2;
  }
  return out;
};

/** Order of two occurrences: by unit, then position. */
const compare = (u1: number, p1: number, u2: number, p2: number): number =>
  u1 - u2 || p1 - p2;

/* ------------------------------ matching ------------------------------ */

/**
 * Units where the phrase occurs, mapped to the positions of every matched
 * token (so a unit with two occurrences carries both runs). A start in slot 0
 * matches when slot i holds start + i in the same unit for every later slot;
 * the slots are sorted, so each is walked once, in step with slot 0.
 */
const phraseMatches = (slots: Slot[]): Map<number, number[]> => {
  const out = new Map<number, number[]>();
  const at = slots.map(() => 0);
  const [first] = slots;
  for (let s = 0; s < first.length; s += 2) {
    const unit = first[s];
    const start = first[s + 1];
    let ok = true;
    for (let i = 1; i < slots.length && ok; i++) {
      const slot = slots[i];
      while (
        at[i] < slot.length &&
        compare(slot[at[i]], slot[at[i] + 1], unit, start + i) < 0
      ) at[i] += 2;
      ok = at[i] < slot.length && slot[at[i]] === unit &&
        slot[at[i] + 1] === start + i;
    }
    if (!ok) continue;
    const positions = out.get(unit) ?? [];
    for (let i = 0; i < slots.length; i++) positions.push(start + i);
    out.set(unit, positions);
  }
  return out;
};

export type SearchHit = {
  unitIndex: number;
  score: number;
  /** Ordinal positions (within the unit) of matched tokens, sorted. */
  positions: number[];
};

/**
 * Start positions of each phrase occurrence in a hit, recovered from its
 * matched token positions. A phrase of length `phraseLen` contributes a run of
 * that many consecutive positions (see `phraseMatches`); `positions` is sorted
 * and de-duplicated, so maximal runs of consecutive positions split into
 * occurrences `phraseLen` tokens apart. Natural-language phrases don't overlap,
 * so two occurrences never interleave within one run.
 */
export const occurrences = (
  positions: number[],
  phraseLen: number,
): number[] => {
  const starts: number[] = [];
  let i = 0;
  while (i < positions.length) {
    let runLen = 1;
    while (
      i + runLen < positions.length &&
      positions[i + runLen] === positions[i + runLen - 1] + 1
    ) runLen++;
    for (let j = 0; j + phraseLen <= runLen; j += phraseLen) {
      starts.push(positions[i] + j);
    }
    i += runLen;
  }
  return starts;
};

/**
 * Result filters. With no `edition`, search is scoped to each work's canonical
 * edition (so a corpus-wide query returns one hit per work, not one per
 * printing); `edition: "all"` searches every edition, and a year slug searches
 * just that one. Naming a `work` scopes by containment: a composite edition's
 * scope includes the editions borrowed into it (see `scopeEditions`).
 */
export type Filters = { author?: string; work?: string; edition?: string };

export const ALL_EDITIONS = "all";

/**
 * Resolve the filters to the editions in scope, as a 0/1 mask over the
 * manifest's edition list — the one scope rule shared by the universe-filter
 * routes (search, frequency, concordance, keywords, collocations).
 *
 * With no work named, an edition qualifies by its own flags: canonical by
 * default, every printing for `edition: "all"`, or the named year. With a
 * work, scope is containment: the work's editions passing the edition filter,
 * plus every edition spliced into them as borrowed children (`members`,
 * transitive, regardless of those editions' own canonical flags) — so scoping
 * to a collection reaches the borrowed works whose units carry their own
 * editions (see builder.ts). The author filter then applies to each edition's
 * own ref — who wrote that text — borrowed or not.
 */
export const scopeEditions = (
  editions: EditionRef[],
  filters: Filters,
): Uint8Array => {
  const mask = new Uint8Array(editions.length);
  const editionOk = (ref: EditionRef): boolean =>
    filters.edition === undefined
      ? ref.canonical
      : filters.edition === ALL_EDITIONS || ref.edition === filters.edition;
  editions.forEach((ref, i) => {
    if (filters.work !== undefined && ref.work !== filters.work) return;
    if (!editionOk(ref)) return;
    mask[i] = 1;
    if (filters.work !== undefined) {
      for (const member of ref.members) mask[member] = 1;
    }
  });
  if (filters.author !== undefined) {
    editions.forEach((ref, i) => {
      if (!writtenBy(ref, filters.author!)) mask[i] = 0;
    });
  }
  return mask;
};

/**
 * Whether an author filter covers an edition: the slug names one of its
 * authors (membership, so a co-author's filter finds a shared work), or it is
 * the work's host slug, the joint identity a co-authored work's URLs use
 * (e.g. "bell-dee"), so a filter taken from a work's URL finds that work.
 */
export const writtenBy = (ref: EditionRef, author: string): boolean =>
  ref.hostSlug === author || ref.authors.includes(author);

/* -------------------------------- BM25 -------------------------------- */

/** Saturation of term frequency, and the strength of length normalisation —
 * the conventional BM25 defaults. */
const BM25_K1 = 1.2;
const BM25_B = 0.75;

/** BM25 inverse document frequency (Robertson–Spärck-Jones, +1 inside the log
 * so it can never go negative for very common terms). */
const bm25Idf = (docs: number, df: number): number =>
  Math.log(1 + (docs - df + 0.5) / (df + 0.5));

/** BM25 saturating term frequency with document-length normalisation: `length`
 * is the unit's token count, `avgLength` the corpus mean. */
const bm25Tf = (tf: number, length: number, avgLength: number): number => {
  // bm25Tf only runs for a hit, which means the corpus has matched tokens, so
  // the mean unit length is positive.
  const norm = 1 - BM25_B + BM25_B * (length / avgLength);
  return (tf * (BM25_K1 + 1)) / (tf + BM25_K1 * norm);
};

export const search = async (
  artefacts: ServeArtefacts,
  q: string,
  filters: Filters = {},
  options: SearchOptions = DEFAULT_OPTIONS,
  version: Version = "edited",
): Promise<SearchHit[]> => {
  const words = await parseQuery(artefacts, q);
  if (words.length === 0) return [];
  // Every word's postings are read at once (in a Worker, parallel R2 ranges).
  const slots = await Promise.all(
    words.map((word) => slotPostings(artefacts, word, options, version)),
  );
  // A phrase can only match where every word does, so bail at the first gap.
  if (slots.some((slot) => slot.length === 0)) return [];
  const candidates = phraseMatches(slots);

  const { units, manifest } = artefacts;
  // BM25 constants for this query. The phrase is one term: its document
  // frequency is the number of units it matches (corpus-wide, before scoping),
  // and N and the mean unit length come from the manifest stats.
  const idf = bm25Idf(manifest.stats.units, candidates.size);
  const avgLength = manifest.stats.tokens / Math.max(1, manifest.stats.units);
  const inScope = scopeEditions(manifest.editions, filters);
  const hits: SearchHit[] = [];
  for (const [unitIndex, positions] of candidates) {
    // phraseMatches only records a unit with at least one match, so positions
    // is always non-empty here.
    if (inScope[units.edition[unitIndex]] === 0) continue;
    const sorted = [...new Set(positions)].sort((a, b) => a - b);
    // Term frequency is the count of phrase occurrences (each is a run of
    // `words.length` consecutive matched positions; see `occurrences`).
    const tf = occurrences(sorted, words.length).length;
    const weight = units.isTitle[unitIndex] === 1 ? 3 : 1;
    hits.push({
      unitIndex,
      positions: sorted,
      score: weight * idf * bm25Tf(tf, units.tokenCount[unitIndex], avgLength),
    });
  }
  hits.sort((a, b) => b.score - a.score || a.unitIndex - b.unitIndex);
  return hits;
};

/**
 * Character ranges of the matched tokens in a block's extracted text, for
 * markit's `highlight`. The block is re-tokenized in the requested version —
 * offsets line up with the build's by construction (one tokenizer). Runs of
 * consecutive matched tokens (the phrase) become one range, so the words
 * between them are marked too.
 */
export const matchRanges = (
  block: Block,
  positions: number[],
  version: TextVersion,
): HighlightRange[] => {
  const tokens = tokenize(block, { version });
  const ranges: HighlightRange[] = [];
  for (const position of positions) {
    // The positions index into this same tokenization (the version's), so the
    // token always exists.
    const token = tokens[position]!;
    const last = ranges[ranges.length - 1];
    if (last !== undefined && tokens[position - 1]?.end === last.end) {
      last.end = token.end;
    } else ranges.push({ start: token.start, end: token.end });
  }
  return ranges;
};
