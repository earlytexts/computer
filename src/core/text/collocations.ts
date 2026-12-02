/**
 * Collocations over the built artefacts: given a NODE word, the words that
 * occur near it more often than chance — the conceptual neighbourhood of a
 * term ("what clusters around _liberty_, _cause_, _passion_").
 *
 * Where keyness (keywords.ts) finds distinctive *terms* by comparing a target
 * subcorpus with a reference, collocation finds distinctive *pairings* by
 * comparing how often a word appears in the node's company with how often it
 * appears at all. It is therefore *positional*: the inverted index alone cannot
 * say what stands next to a given token, so the node's units are read from the
 * ordered token stream (tokens.bin) and a window of ±N tokens is walked around
 * each node occurrence. Windows are clamped to their unit (a block), so context
 * never bleeds across a paragraph boundary, and overlapping windows count each
 * physical context position once — so a collocate's co-occurrence count can
 * never exceed its total frequency, keeping every contingency table consistent.
 *
 * For each candidate collocate three complementary association measures are
 * reported, the standard toolkit in corpus linguistics — they disagree by
 * design, so a client can rank by whichever question it is asking:
 *
 *   - PMI (pointwise mutual information): log₂ of observed over expected
 *     co-occurrence. Pure effect size; favours rare, tightly-bound pairs (the
 *     vivid lexical neighbours) but is noisy for low counts.
 *   - log-likelihood (Dunning's G²): a 2×2 significance test — how much
 *     evidence there is that the pairing is non-random. Scales with frequency,
 *     so it surfaces confident, often grammatical, collocates.
 *   - t-score: (O − E) / √O, a frequency-weighted confidence that, like G²,
 *     rewards common collocates; the conventional companion to PMI.
 *
 * Collocates are grouped at one of three levels (the `mode`), exactly as
 * keyness groups its terms: the citation-form LEMMA (default), the inflection
 * FORM bucket, or the SURFACE spelling as written. No stop-word list is
 * applied — t-score and G² naturally surface function-word collocates while
 * PMI surfaces the lexical ones, which is the point of reporting all three.
 *
 * Counting is over the edited reading text only: the ordered token stream
 * exists for that version alone (the original text lives in the postings
 * overlay), so collocations are an edited-text measure.
 */

import type { KeyMode } from "./keywords.ts";

export type { KeyMode };

export type CollocationOptions = {
  /** Half-width of the context window, in tokens (so the span is ±window). */
  window: number;
  /** Minimum co-occurrence count for a collocate to be scored (noise floor). */
  minCount: number;
  /** Maximum rows to return, after ranking by log-likelihood. */
  limit: number;
};

export type CollocationRow = {
  /** The lemma, form bucket, or surface form (per `mode`). */
  term: string;
  /** Times the collocate falls within the node's window (the co-occurrence). */
  cooccurrence: number;
  /** The collocate's total occurrences in the scoped subcorpus. */
  total: number;
  /** Pointwise mutual information (log₂ observed/expected): the effect size. */
  pmi: number;
  /** Dunning's log-likelihood (G²): the significance of the association. */
  logLikelihood: number;
  /** t-score ((O−E)/√O): frequency-weighted confidence. */
  tScore: number;
};

export type CollocationResult = {
  /** Total tokens in the scoped subcorpus (the rate denominator, N). */
  scopeTokens: number;
  /** Occurrences of the node word in scope. */
  nodeCount: number;
  /** Context positions examined across all node windows (R1). */
  windowTokens: number;
  /** Collocates, ranked by log-likelihood descending. */
  rows: CollocationRow[];
};

/**
 * What collocates are counted under, at the mode's level: each surface's group
 * (its default reading's lemma, or itself for `exact`), and the groups'
 * labels. The default reading is the right approximation for the token
 * stream, which carries no per-occurrence reading.
 */
export type CollocationGroups = {
  groupOf: ArrayLike<number>;
  labels: string[];
};

/** The scope's size and word counts, from the count tables. */
export type CollocationCounts = {
  /** Total tokens in scope (N). */
  scopeTokens: number;
  /**
   * Each surface's occurrences in scope, in the edited text (summed from the
   * editions' count tables). A thunk, read only when there is a node to score.
   */
  surfaceTotals: () => Promise<ArrayLike<number>>;
};

const LOG2 = Math.log(2);
const round2 = (n: number): number => Math.round(n * 100) / 100;

/** A 2×2 cell's contribution to G²: 0 when the cell is empty. */
const llCell = (observed: number, expected: number): number =>
  observed === 0 ? 0 : observed * Math.log(observed / expected);

/**
 * Score the collocates of a node word. Pure over the artefacts: the serve layer
 * resolves the node to its surface ids, sums the scope's counts, and streams
 * the in-scope units the node occurs in from tokens.bin: `eachNodeUnit` hands
 * each one's surface-id stream to a visitor, which tallies it and keeps
 * nothing, so memory does not grow with the scope. Marginal frequencies
 * (every collocate's total, and N) come from the count tables over the same
 * scope, so the rates are consistent with the search/keyness counts.
 */
export const collocations = async (
  groups: CollocationGroups,
  counts: CollocationCounts,
  nodeSurfaces: Set<number>,
  eachNodeUnit: (visit: (surfaces: Uint32Array) => void) => Promise<void>,
  options: CollocationOptions,
): Promise<CollocationResult> => {
  const { scopeTokens } = counts;
  // An empty scope or node visits no units, and so returns `none` below.
  const none = { scopeTokens, nodeCount: 0, windowTokens: 0, rows: [] };

  const { groupOf, labels } = groups;
  // The node's own groups are never reported as collocates of themselves.
  const nodeGroups = new Set<number>();
  for (const id of nodeSurfaces) nodeGroups.add(groupOf[id]);

  // Walk each node unit's token stream, collecting the distinct context
  // positions around every node occurrence (windows clamped to the unit,
  // overlaps de-duplicated), and tally their groups (O11) and total (R1).
  const cooccurrence = new Float64Array(labels.length);
  let nodeCount = 0;
  let windowTokens = 0;
  const window = options.window;
  await eachNodeUnit((surfaces) => {
    const len = surfaces.length;
    const nodeAt = new Uint8Array(len); // node positions, to exclude as context
    const positions: number[] = [];
    for (let p = 0; p < len; p++) {
      if (nodeSurfaces.has(surfaces[p])) {
        nodeAt[p] = 1;
        positions.push(p);
      }
    }
    // Only units the node actually occurs in are visited, so positions is
    // non-empty.
    nodeCount += positions.length;
    const context = new Uint8Array(len); // a position counted at most once
    for (const p of positions) {
      const lo = Math.max(0, p - window);
      const hi = Math.min(len - 1, p + window);
      for (let k = lo; k <= hi; k++) {
        if (nodeAt[k] === 1 || context[k] === 1) continue;
        context[k] = 1;
        cooccurrence[groupOf[surfaces[k]]]++;
        windowTokens++;
      }
    }
  });
  if (nodeCount === 0) return none;

  // Marginal frequency of every group in scope (C1), each surface counted
  // under its default reading's group.
  const surfaceTotals = await counts.surfaceTotals();
  const total = new Float64Array(labels.length);
  for (let id = 0; id < groupOf.length; id++) {
    total[groupOf[id]] += surfaceTotals[id];
  }

  const n = scopeTokens;
  const r1 = windowTokens;
  const rows: CollocationRow[] = [];
  for (let group = 0; group < labels.length; group++) {
    const o11 = cooccurrence[group];
    if (o11 < options.minCount || nodeGroups.has(group)) continue;
    const c1 = total[group];
    const e11 = (r1 * c1) / n;

    // 2×2 contingency table (collocate in/out of the node window × in/out of
    // the scope): all four cells are non-negative because each context
    // position is counted once, so O11 ≤ C1 and O11 ≤ R1.
    const o12 = r1 - o11;
    const o21 = c1 - o11;
    const o22 = n - r1 - o21;
    const e12 = (r1 * (n - c1)) / n;
    const e21 = ((n - r1) * c1) / n;
    const e22 = ((n - r1) * (n - c1)) / n;
    const logLikelihood = 2 *
      (llCell(o11, e11) + llCell(o12, e12) +
        llCell(o21, e21) + llCell(o22, e22));

    rows.push({
      term: labels[group],
      cooccurrence: o11,
      total: c1,
      pmi: round2(Math.log(o11 / e11) / LOG2),
      logLikelihood: round2(logLikelihood),
      tScore: round2((o11 - e11) / Math.sqrt(o11)),
    });
  }

  rows.sort((x, y) =>
    y.logLikelihood - x.logLikelihood ||
    y.cooccurrence - x.cooccurrence ||
    // collocate terms are distinct group labels, so they never tie.
    (x.term < y.term ? -1 : 1)
  );
  return {
    scopeTokens,
    nodeCount,
    windowTokens,
    rows: rows.slice(0, options.limit),
  };
};
