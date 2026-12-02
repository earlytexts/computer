/**
 * Serve the count tables (see artefacts.ts, `Counts`): a scope's word counts
 * as the sum of its editions' vectors, read by range. The index and the labels
 * are read once per instance.
 *
 * A sum can also be taken as a universe's precomputed total less the editions
 * of that universe outside the scope; whichever way reads fewer bytes is used.
 * So keywords' reference side (typically every canonical edition but the
 * target's) costs the total plus the target's vectors, not the whole table.
 */

import {
  COUNT_LABELS,
  type CountGrouping,
  type CountKind,
  type CountRange,
  COUNTS_BIN,
  COUNTS_JSON,
  COUNTS_LEMMA_OF,
  type CountsIndex,
  type Manifest,
  uint32s,
} from "../artefacts.ts";
import { type Blobs, readRanges, required } from "../blobs.ts";
import { once } from "./memo.ts";

export type CountStore = {
  /** Total tokens in the editions `mask` marks (1 = in). */
  tokens: (mask: ArrayLike<number>) => Promise<number>;
  /** A kind's counts summed over the editions `mask` marks, one per group. */
  sum: (kind: CountKind, mask: ArrayLike<number>) => Promise<Float64Array>;
  /** The group labels of a grouping, parallel to its counts. */
  labels: (grouping: CountGrouping) => Promise<string[]>;
  /**
   * Each surface's group at a grouping — its default reading's lemma, or
   * itself for `exact` — with the groups' labels (what collocations count
   * context words under).
   */
  groups: (
    grouping: CountGrouping,
  ) => Promise<{ groupOf: ArrayLike<number>; labels: string[] }>;
};

/**
 * Ranges this close together are read as one request: an author's vectors
 * usually sit within one or two spans, and a year-pinned scope's scattered
 * small vectors in a few. Reads are capped well under a Worker's subrequests.
 */
const GAP = 256 * 1024;
const MAX_READS = 16;

export const createCountStore = (
  blobs: Blobs,
  manifest: () => Promise<Manifest>,
): CountStore => {
  const index = once(async (): Promise<CountsIndex> =>
    JSON.parse(required(COUNTS_JSON, await blobs.getText(COUNTS_JSON)))
  );
  const labels = {
    lemma: once(() => readLabels(blobs, "lemma")),
    exact: once(() => readLabels(blobs, "exact")),
  };
  const lemmaOf = once(async () =>
    uint32s(required(COUNTS_LEMMA_OF, await blobs.get(COUNTS_LEMMA_OF)))
  );

  return {
    tokens: async (mask) => {
      const { tokens } = await index();
      let total = 0;
      for (let e = 0; e < tokens.length; e++) {
        if (mask[e] === 1) total += tokens[e];
      }
      return total;
    },
    sum: async (kind, mask) => {
      const [idx, m] = await Promise.all([index(), manifest()]);
      const plan = cheapest(idx, kind, mask, (e) => m.editions[e].canonical);
      const grouping = kind.split("-")[1] as CountGrouping;
      const out = new Float64Array(idx.groups[grouping]);
      const vectors = await readRanges(
        blobs,
        COUNTS_BIN,
        plan.map((term) => term.range),
        { gap: GAP, maxReads: MAX_READS },
      );
      vectors.forEach((bytes, i) => {
        const words = uint32s(bytes);
        const sign = plan[i].sign;
        for (let w = 0; w < words.length; w += 2) {
          out[words[w]] += sign * words[w + 1];
        }
      });
      return out;
    },
    labels: (grouping) => labels[grouping](),
    groups: async (grouping) => {
      const names = await labels[grouping]();
      if (grouping === "lemma") {
        return { groupOf: await lemmaOf(), labels: names };
      }
      return {
        groupOf: Uint32Array.from({ length: names.length }, (_, id) => id),
        labels: names,
      };
    },
  };
};

/** One vector of a sum, added or subtracted. */
type Term = { range: CountRange; sign: 1 | -1 };

/**
 * The cheapest way to sum the editions `mask` marks: their vectors added
 * directly, or a universe's total (canonical, or all) less the vectors of its
 * editions outside the mask, when the mask lies within that universe. Cost is
 * the bytes read.
 */
const cheapest = (
  index: CountsIndex,
  kind: CountKind,
  mask: ArrayLike<number>,
  canonical: (edition: number) => boolean,
): Term[] => {
  const ranges = index.editions[kind];
  const universe = index.universe[kind];
  const members = (include: (e: number) => boolean): Term[] =>
    ranges.flatMap((range, e) =>
      include(e) ? [{ range, sign: 1 as const }] : []
    );
  const inMask = (e: number) => mask[e] === 1;
  const plans: Term[][] = [members(inMask)];
  for (
    const [total, within] of [
      [universe.canonical, canonical],
      [universe.all, () => true],
    ] as const
  ) {
    if (!ranges.every((_, e) => !inMask(e) || within(e))) continue;
    const less = members((e) => within(e) && !inMask(e))
      .map((term): Term => ({ range: term.range, sign: -1 }));
    plans.push([{ range: total, sign: 1 }, ...less]);
  }
  const cost = (plan: Term[]) => plan.reduce((n, t) => n + t.range[1], 0);
  return plans.reduce((best, plan) => cost(plan) < cost(best) ? plan : best)
    .filter((term) => term.range[1] > 0); // an empty vector reads nothing
};

const readLabels = async (
  blobs: Blobs,
  grouping: CountGrouping,
): Promise<string[]> => {
  const key = COUNT_LABELS[grouping];
  return JSON.parse(required(key, await blobs.getText(key)));
};
