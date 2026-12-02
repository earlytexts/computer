/**
 * Concordance / KWIC (keyword-in-context) line building.
 *
 * Search returns one hit per matching block; a concordance instead shows one
 * line per *occurrence*, with the keyword centred between trimmed, fixed-width
 * windows of context (a few words each side). The lines can be sorted by the
 * words immediately left or right of the keyword, which clusters fixed phrases
 * ("cause and effect") and governing terms ("first cause", "final cause") — the
 * usual way to study how a word is used across a corpus.
 *
 * This module is pure: given a block's extracted text, its tokenization, and an
 * occurrence's start token, it slices the context windows; and given a unit's
 * token stream (surface ids), it records an occurrence's sort key. The
 * orchestration (reading streams and blocks, paginating) lives in api.ts.
 */

import type { Token } from "@earlytexts/markit";

/** How lines are ordered: corpus order, or by the words left/right of the
 * keyword (nearest first). */
export type Sort = "position" | "left" | "right";

/** The sliced parts of one concordance line. */
export type LineParts = {
  /** Context to the left of the keyword, in reading order ("" at block start). */
  left: string;
  /** The matched phrase, verbatim from the block's text. */
  keyword: string;
  /** Context to the right of the keyword, in reading order ("" at block end). */
  right: string;
  /** True when context was cut at the word limit rather than the block edge. */
  leftTruncated: boolean;
  rightTruncated: boolean;
};

/**
 * Build the KWIC parts for the occurrence whose first token is `start`, given
 * the block's extracted text and its tokens (markit's, whose offsets index
 * that text), the phrase length, and how many context words to keep on each
 * side.
 */
export const lineParts = (
  text: string,
  tokens: Token[],
  start: number,
  phraseLen: number,
  context: number,
): LineParts => {
  const last = tokens.length - 1;
  const end = start + phraseLen - 1; // last token of the keyword
  const leftFrom = Math.max(0, start - context);
  const rightTo = Math.min(last, end + context);
  return {
    left: start > 0
      ? text.slice(tokens[leftFrom].start, tokens[start - 1].end)
      : "",
    keyword: text.slice(tokens[start].start, tokens[end].end),
    right: end < last
      ? text.slice(tokens[end + 1].start, tokens[rightTo].end)
      : "",
    leftTruncated: leftFrom > 0,
    rightTruncated: rightTo < last,
  };
};

/**
 * Record an occurrence's sort key at `slot` in `keys` (`depth` ids a slot):
 * the surface ids of its context words on `side`, nearest first, from its
 * unit's token stream — the first `depth` of them, none past `window` or the
 * unit's edge (-1 fills the rest). Surfaces are folded and sorted, so ids
 * order as the words do, and -1, like a missing word, sorts first: comparing
 * keys (`compareKeys`) orders as comparing the words does.
 */
export const recordKey = (
  keys: Int32Array,
  slot: number,
  depth: number,
  surfaces: ArrayLike<number>,
  occurrence: { start: number; phraseLen: number; side: "left" | "right" },
  window: number,
): void => {
  const { start, phraseLen, side } = occurrence;
  for (let i = 0; i < depth; i++) {
    const at = side === "left" ? start - 1 - i : start + phraseLen + i;
    keys[slot * depth + i] = i < window && at >= 0 && at < surfaces.length
      ? surfaces[at]
      : -1;
  }
};

/** Lexicographic comparison of two slots' keys (see `recordKey`). */
export const compareKeys =
  (keys: Int32Array, depth: number) => (a: number, b: number): number => {
    for (let i = 0; i < depth; i++) {
      const d = keys[a * depth + i] - keys[b * depth + i];
      if (d !== 0) return d;
    }
    return 0;
  };
