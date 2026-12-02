/**
 * Keyness over the built artefacts: the words a target subcorpus uses more than
 * the rest of the corpus does, ranked by statistical over-representation.
 *
 * Unlike search/frequency/concordance, this takes no query — it is a discovery
 * tool. Given the term counts of a TARGET subcorpus and of a REFERENCE
 * subcorpus (the serve layer decides the partition from author/work/edition
 * scope and sums those editions' count tables, built by build/counts.ts), it
 * scores the difference with two complementary measures, the standard pairing
 * in corpus linguistics:
 *
 *   - log-likelihood (Dunning's G²): a significance test — how much evidence
 *     there is that the term's rate differs between target and reference. It
 *     scales with sample size, so on its own it ranks frequent words highly even
 *     for a tiny effect (the same failure mode as a raw count).
 *   - log-ratio: the effect size — log₂ of the ratio of the term's relative
 *     frequency in the target to its relative frequency in the reference. A zero
 *     reference count is smoothed (Hardie) so the ratio stays finite.
 *
 * Results are the terms over-represented in the target (positive log-ratio),
 * ranked by G². No stop-word list is applied: function words tend to occur at
 * similar rates in like prose and so score low, while a genuine stylistic marker
 * ("betwixt" for "between") is exactly the kind of distinctive vocabulary the
 * measure is meant to surface.
 *
 * Terms are grouped at one of three levels (the `mode`): the citation-form LEMMA
 * (default — "causes"/"caused" → "cause"), the inflection FORM bucket (counted
 * as the lemma, since the register supplies curated lemmas), or the EXACT
 * spelling as written. The counts are over the same index search uses, so the
 * `version` handling (edited primary, original via the overlay) matches.
 */

import type { ServeArtefacts } from "../artefacts.ts";

/** Which type level terms are grouped and reported at. */
export type KeyMode = "lemma" | "form" | "exact";

export type KeynessOptions = {
  /** Minimum target occurrences for a term to be scored (noise floor). */
  minCount: number;
  /** Maximum rows to return, after ranking by log-likelihood. */
  limit: number;
};

/** The two sides' counts: per group (parallel to the labels), and in total. */
export type KeynessCounts = {
  /** Each group's occurrences in the target subcorpus. */
  target: ArrayLike<number>;
  /** Each group's occurrences in the reference subcorpus. */
  reference: ArrayLike<number>;
  /** Total tokens in the target subcorpus (the rate denominator); not 0. */
  targetTokens: number;
  /** Total tokens in the reference subcorpus; not 0. */
  referenceTokens: number;
};

export type KeynessRow = {
  /** The lemma, form bucket, or surface form (per `mode`). */
  term: string;
  /** Occurrences in the target subcorpus. */
  target: number;
  /** Occurrences in the reference subcorpus. */
  reference: number;
  /** Dunning's log-likelihood (G²): the significance of the difference. */
  logLikelihood: number;
  /** log₂ of the relative-frequency ratio (target / reference): the effect size. */
  logRatio: number;
};

/**
 * Score the keyness of every term from the two sides' counts: the terms
 * over-represented in the target, ranked by log-likelihood descending. Pure:
 * the serve layer sums the count tables and supplies the group labels.
 */
export const keyness = (
  labels: string[],
  counts: KeynessCounts,
  options: KeynessOptions,
): KeynessRow[] => {
  const { target, reference, targetTokens, referenceTokens } = counts;
  const total = targetTokens + referenceTokens;
  const rows: KeynessRow[] = [];
  for (let group = 0; group < labels.length; group++) {
    const a = target[group];
    if (a < options.minCount) continue;
    const b = reference[group];
    // Over-representation only: the target's rate must exceed the reference's.
    if (a / targetTokens <= b / referenceTokens) continue;

    const expectedTarget = (targetTokens * (a + b)) / total;
    const expectedReference = (referenceTokens * (a + b)) / total;
    const logLikelihood = 2 *
      (llTerm(a, expectedTarget) + llTerm(b, expectedReference));

    // Smooth a zero reference count by half an occurrence so the ratio is finite.
    const targetRate = a / targetTokens;
    const referenceRate = (b === 0 ? 0.5 : b) / referenceTokens;
    const logRatio = Math.log(targetRate / referenceRate) / LOG2;

    rows.push({
      term: labels[group],
      target: a,
      reference: b,
      logLikelihood: round2(logLikelihood),
      logRatio: round2(logRatio),
    });
  }

  rows.sort((x, y) =>
    y.logLikelihood - x.logLikelihood ||
    y.logRatio - x.logRatio ||
    // terms are distinct group labels, so they never tie.
    (x.term < y.term ? -1 : 1)
  );
  return rows.slice(0, options.limit);
};

/**
 * A static surface -> group map at a mode's level, grouping each surface by its
 * *default* reading (its first lemma word for `lemma`/`form`, its own spelling
 * for `exact`). For consumers that count over the surface-keyed token stream
 * (collocations, whose `tokens.bin` carries no per-occurrence reading), where a
 * surface's default reading is the right approximation.
 */
export const surfaceGroups = (
  artefacts: ServeArtefacts,
  mode: KeyMode,
): { groupOf: Int32Array; labels: string[] } => {
  const { vocab, lemmas } = artefacts;
  const surfaces = vocab.surfaces.length;
  const groupOf = new Int32Array(surfaces);
  if (mode === "exact") {
    for (let id = 0; id < surfaces; id++) groupOf[id] = id;
    return { groupOf, labels: vocab.surfaces };
  }
  const index = new Map(lemmas.map((lemma, group) => [lemma, group]));
  for (let id = 0; id < surfaces; id++) {
    groupOf[id] = index.get(vocab.readings[id][0][0].lemma)!;
  }
  return { groupOf, labels: lemmas };
};

const LOG2 = Math.log(2);

/** A term's contribution to G²: 0 when it never occurs on that side. */
const llTerm = (observed: number, expected: number): number =>
  observed === 0 ? 0 : observed * Math.log(observed / expected);

const round2 = (n: number): number => Math.round(n * 100) / 100;
