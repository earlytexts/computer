/**
 * Build the count tables (see artefacts.ts, `Counts`): every edition's word
 * counts for each text version at each grouping, plus their sums over the
 * canonical editions and over all of them. Keywords then sums a scope's
 * editions instead of tallying the whole postings index, which a Worker cannot
 * hold; the collocation totals sum the edited exact counts.
 *
 * Every keywords and collocations scope resolves to a set of editions, so the
 * edition is the atom: a sum over a scope's editions equals the old per-unit
 * tally over its units exactly (the counts are integers).
 *
 * Vectors are laid out kind by kind; within a kind, the canonical editions
 * come first and then the other printings, each in manifest order (which
 * keeps an author's editions together), so a scope's vectors are close
 * together and read in few ranges.
 */

import {
  bucketSurfaces,
  COUNT_KINDS,
  type CountGrouping,
  type CountKind,
  type CountRange,
  type Counts,
  type CountsIndex,
  type Manifest,
  type Postings,
  readingOf,
  type UnitTable,
  type Vocab,
} from "../artefacts.ts";

/** What the count tables are counted from. */
export type CountSource = {
  manifest: Manifest;
  units: UnitTable;
  vocab: Vocab;
  postings: Postings;
  overlayPostings: Postings;
  affectedUnits: number[];
};

export const buildCounts = (source: CountSource): Counts => {
  const { manifest, units, vocab } = source;
  const editions = manifest.editions.length;
  const lemmas = bucketSurfaces(vocab).lemmas;
  const labels: Record<CountGrouping, string[]> = {
    lemma: lemmas,
    exact: vocab.surfaces,
  };
  const tokens = new Array<number>(editions).fill(0);
  for (let unit = 0; unit < units.edition.length; unit++) {
    tokens[units.edition[unit]] += units.tokenCount[unit];
  }

  // Canonical editions first, then the other printings, each in manifest
  // order: an author's canonical editions (the default scope) sit together.
  const canonical = (e: number) => manifest.editions[e].canonical;
  const all = manifest.editions.map((_, e) => e);
  const order = [
    ...all.filter(canonical),
    ...all.filter((e) => !canonical(e)),
  ];

  const affected = new Set(source.affectedUnits);
  const edited = new Set<number>(); // editions with editorial markup
  for (const unit of affected) edited.add(units.edition[unit]);

  const words: number[] = [];
  const index: CountsIndex = {
    groups: { lemma: lemmas.length, exact: vocab.surfaces.length },
    tokens,
    editions: {} as CountsIndex["editions"],
    universe: {} as CountsIndex["universe"],
  };
  const write = (vector: Map<number, number>): CountRange => {
    const offset = words.length * 4;
    for (const group of [...vector.keys()].sort((a, b) => a - b)) {
      words.push(group, vector.get(group)!);
    }
    return [offset, words.length * 4 - offset];
  };

  for (const kind of COUNT_KINDS) {
    const [version, grouping] = kind.split("-") as [string, CountGrouping];
    const groupsFor = grouper(vocab, lemmas, grouping);
    const vectors = version === "edited"
      ? tally(source.postings, groupsFor, units, editions)
      : originalVectors(source, groupsFor, affected, editions);
    const ranges: CountRange[] = new Array(editions);
    for (const edition of order) {
      ranges[edition] = version === "original" && !edited.has(edition)
        ? index.editions[`edited-${grouping}` as CountKind][edition]
        : write(vectors[edition]);
    }
    index.editions[kind] = ranges;
    index.universe[kind] = {
      canonical: write(sum(vectors, canonical)),
      all: write(sum(vectors, () => true)),
    };
  }
  // Each surface's default lemma group (its default reading's first word),
  // which collocations count context words under.
  const lemmaGroup = new Map(lemmas.map((lemma, group) => [lemma, group]));
  const lemmaOf = Uint32Array.from(
    vocab.readings,
    (readings) => lemmaGroup.get(readings[0][0].lemma)!,
  );
  return { index, bin: Uint32Array.from(words), labels, lemmaOf };
};

/** The group ids a posting (surface id + its resolved reading) counts under. */
type Grouper = (id: number, reading: number) => number[];

/**
 * The grouping for a count. `exact` counts each occurrence under its printed
 * surface, independent of reading. `lemma` counts it under the resolved
 * reading's citation lemma(s): a surface's occurrences can count under
 * different lemmas as their readings resolve, and a contraction counts under
 * each of its words' lemmas. An exempt occurrence (inside a name, citation or
 * foreign passage) reads as its own surface, which is a lemma only if some
 * register reading has it; otherwise it is not counted at the lemma level.
 */
const grouper = (
  vocab: Vocab,
  lemmas: string[],
  grouping: CountGrouping,
): Grouper => {
  if (grouping === "exact") return (id) => [id];
  const index = new Map(lemmas.map((lemma, group) => [lemma, group]));
  return (id, reading) =>
    readingOf(vocab, id, reading).flatMap((word) => {
      const group = index.get(word.lemma);
      return group === undefined ? [] : [group];
    });
};

/**
 * Each edition's counts over a postings file, skipping the units in `skip`
 * (the overlay-covered units, when counting the original text's primary
 * side).
 */
const tally = (
  postings: Postings,
  groupsFor: Grouper,
  units: UnitTable,
  editions: number,
  skip?: Set<number>,
): Map<number, number>[] => {
  const vectors = Array.from(
    { length: editions },
    () => new Map<number, number>(),
  );
  const { offsets, pairs, readings } = postings;
  for (let id = 0; id < offsets.length - 1; id++) {
    for (let p = offsets[id]; p < offsets[id + 1]; p++) {
      const unit = pairs[p * 2];
      if (skip?.has(unit)) continue;
      const vector = vectors[units.edition[unit]];
      for (const group of groupsFor(id, readings[p])) {
        vector.set(group, (vector.get(group) ?? 0) + 1);
      }
    }
  }
  return vectors;
};

/**
 * Each edition's counts over its original text: the overlay's postings for the
 * units with editorial markup, the primary index's for the rest (as search
 * reads them).
 */
const originalVectors = (
  source: CountSource,
  groupsFor: Grouper,
  affected: Set<number>,
  editions: number,
): Map<number, number>[] => {
  const { units } = source;
  const primary = tally(source.postings, groupsFor, units, editions, affected);
  const overlay = tally(source.overlayPostings, groupsFor, units, editions);
  return primary.map((vector, edition) => {
    for (const [group, count] of overlay[edition]) {
      vector.set(group, (vector.get(group) ?? 0) + count);
    }
    return vector;
  });
};

/** The sum of the vectors of the editions `include` accepts. */
const sum = (
  vectors: Map<number, number>[],
  include: (edition: number) => boolean,
): Map<number, number> => {
  const total = new Map<number, number>();
  vectors.forEach((vector, edition) => {
    if (!include(edition)) return;
    for (const [group, count] of vector) {
      total.set(group, (total.get(group) ?? 0) + count);
    }
  });
  return total;
};
