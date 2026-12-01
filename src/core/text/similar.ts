/**
 * Similarity over the document-term matrix (item 3 of the roadmap): given a
 * target document, the corpus items whose lexical content most resembles it.
 *
 * Where keyness (keywords.ts) compares a subcorpus's word *rates* against a
 * reference and collocation (collocations.ts) compares a word's *company*
 * against chance, similarity compares whole *vectors*: each (edition, section)
 * document is a point in lemma space (its TF-IDF row in the DTM, already
 * L2-normalised at build time), and two documents are similar when their vectors
 * point the same way — the cosine of the angle between them, which for unit
 * vectors is just their dot product.
 *
 * Coarser items (a whole edition, a whole work) are the sum of their constituent
 * document rows, re-normalised here: summing first and normalising once treats
 * the item as a single bag of words, so a long work and a short one are compared
 * by what they say, not how much. The TF-IDF weights are strictly positive (see
 * buildDtm), so a non-zero dot product means genuine shared vocabulary; items
 * with no overlap (cosine 0) are dropped rather than reported as a tie at the
 * bottom.
 *
 * Pure over the DTM. The corpus is small enough (a few thousand documents) for
 * the build to rank every possible target exhaustively, so this runs at build
 * time only (buildSimilarity): for each target it resolves the document rows
 * (`targetDocs`), partitions the rest of the corpus into the candidate items
 * (`similarCandidates`), and stores the top `MAX_SIMILAR` ranked rows. A request
 * resolves its target the same way (`resolveTargetEdition`, `similarKey`) and
 * reads back the head of that list; because the ranking is a total order, the
 * head of the top 200 is exactly the top N. The vectors never leave the build —
 * only an opaque score does, the same opacity as the search score.
 */

import type { DocRef, Dtm, EditionRef } from "../artefacts.ts";
import type { SimilarLevel } from "../../types.ts";

/** The most items a similarity query returns, and so the most the build stores. */
export const MAX_SIMILAR = 200;

export type SimilarOptions = {
  /** Maximum rows to return, after ranking by similarity. */
  limit: number;
};

export type SimilarRow = {
  /** Index into the serve layer's parallel `groupDocs`/labels arrays. */
  group: number;
  /** Cosine similarity to the target (0–1), rounded; opaque on the wire. */
  score: number;
};

const round4 = (n: number): number => Math.round(n * 10000) / 10000;

/**
 * Rank the candidate items by cosine similarity to the target. The target's
 * aggregate vector is the (re-normalised) sum of `targetDocs`' DTM rows; each
 * candidate group's vector is built the same way and dotted against it. A dense
 * scratch buffer accumulates one group's vector at a time, cleared by walking
 * only the columns it touched, so the whole pass is O(total non-zeros) in time
 * and O(lemmas) in space regardless of how many groups there are.
 */
export const similar = (
  dtm: Dtm,
  targetDocs: number[],
  groupDocs: number[][],
  options: SimilarOptions,
): SimilarRow[] => {
  const { rowPtr, cols, vals, lemmas } = dtm;
  const nLemmas = lemmas.length;

  // The target's aggregate vector and its norm. similarResponse only reaches
  // here after confirming at least one target doc has a non-empty DTM row (whose
  // values are positive), so the vector is non-zero and the norm positive.
  const target = new Float64Array(nLemmas);
  for (const d of targetDocs) {
    for (let i = rowPtr[d]; i < rowPtr[d + 1]; i++) target[cols[i]] += vals[i];
  }
  let targetNorm = 0;
  for (let c = 0; c < nLemmas; c++) targetNorm += target[c] * target[c];
  const targetInv = 1 / Math.sqrt(targetNorm);

  const scratch = new Float64Array(nLemmas);
  const rows: SimilarRow[] = [];
  for (let g = 0; g < groupDocs.length; g++) {
    const docs = groupDocs[g];
    // Accumulate the group's summed vector into scratch, tracking the columns
    // touched so it can be zeroed again without scanning all of `scratch`. A
    // TF-IDF weight is strictly positive, so a zero entry is reliably untouched.
    const touched: number[] = [];
    for (const d of docs) {
      for (let i = rowPtr[d]; i < rowPtr[d + 1]; i++) {
        const c = cols[i];
        if (scratch[c] === 0) touched.push(c);
        scratch[c] += vals[i];
      }
    }
    let dot = 0;
    let norm = 0;
    for (const c of touched) {
      dot += target[c] * scratch[c];
      norm += scratch[c] * scratch[c];
      scratch[c] = 0; // reset for the next group
    }
    if (norm === 0 || dot === 0) continue; // no shared vocabulary
    rows.push({ group: g, score: round4((dot * targetInv) / Math.sqrt(norm)) });
  }

  rows.sort((x, y) => y.score - x.score || x.group - y.group);
  return rows.slice(0, options.limit);
};

/**
 * The key a target's stored ranking is filed under. The target's author is
 * part of it because the excluded "own work" is matched by author and work
 * (so a co-authored edition has one ranking per author).
 */
export const similarKey = (
  level: SimilarLevel,
  author: string,
  edition: number,
  sectionKey: string,
): string => `${level}\t${author}\t${edition}\t${sectionKey}`;

/**
 * Resolve a similarity/topic target's edition: the named printing, or the work's
 * canonical edition when omitted (the work level always takes the canonical
 * printing). Returns the edition's manifest index and its year slug, or undefined
 * when the author/work/edition is absent. Shared by `similar` and `topicMix`.
 */
export const resolveTargetEdition = (
  editions: EditionRef[],
  author: string,
  work: string,
  level: SimilarLevel,
  edition?: string,
): { index: number; slug: string } | undefined => {
  const want = level === "work" ? undefined : edition;
  const index = editions.findIndex((ref) =>
    ref.authors.includes(author) && ref.work === work &&
    (want === undefined ? ref.canonical : ref.edition === want)
  );
  return index === -1 ? undefined : { index, slug: editions[index].edition };
};

/**
 * The document rows making up a target: the one matching section at the section
 * level, or every section of the target edition at the edition/work level (the
 * caller aggregates them). Works over either the DTM's or the topic model's docs.
 */
export const targetDocs = (
  docs: ArrayLike<DocRef>,
  edition: number,
  level: SimilarLevel,
  sectionKey: string,
): number[] => {
  const rows: number[] = [];
  for (let d = 0; d < docs.length; d++) {
    if (docs[d].edition !== edition) continue;
    if (level === "section" && docs[d].sectionPath !== sectionKey) continue;
    rows.push(d);
  }
  return rows;
};

/**
 * The candidate items for a target by `author` of `work`: the documents of the
 * canonical editions (the result universe), minus the target's own work,
 * grouped at the chosen level. `groupDocs[g]` lists group g's document rows
 * (what `similar` scores); `firstDoc[g]` is its first row, which identifies the
 * item (its edition, and at the section level its section).
 */
export const similarCandidates = (
  docs: ArrayLike<DocRef>,
  editions: EditionRef[],
  level: SimilarLevel,
  author: string,
  work: string,
): { groupDocs: number[][]; firstDoc: number[] } => {
  const groupDocs: number[][] = [];
  const firstDoc: number[] = [];
  const groupOf = new Map<string, number>();
  for (let d = 0; d < docs.length; d++) {
    const ref = editions[docs[d].edition];
    if (!ref.canonical) continue;
    if (ref.authors.includes(author) && ref.work === work) continue;
    const key = level === "work"
      ? `${ref.hostSlug}/${ref.work}`
      : level === "edition"
      ? `${docs[d].edition}`
      : `${d}`;
    let g = groupOf.get(key);
    if (g === undefined) {
      g = groupDocs.length;
      groupOf.set(key, g);
      groupDocs.push([]);
      firstDoc.push(d);
    }
    groupDocs[g].push(d);
  }
  return { groupDocs, firstDoc };
};
