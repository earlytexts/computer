/**
 * Build the query index (see ../queryIndex.ts): the dictionary and the
 * postings lists at each level, from the vocabulary and the per-surface
 * postings the builder made. Every bucket a query word can expand to is merged
 * here once, with each occurrence's narrow-net verdict baked into its position
 * word, so the serve side reads one list and needs no vocabulary.
 *
 * The buckets replicate the old serve-side expansion exactly. A one-word key's
 * members are the surfaces some reading of which has a word with that spelling
 * (or lemma); a multi-word key (a whole reading of more than one word, which
 * is what a fused query folds to) has as members the surfaces in its first
 * word's bucket some reading of which is that whole reading. An occurrence's
 * RESOLVED_BIT says whether its resolved reading has the key as a word's
 * spelling (lemma), or for a multi-word key as its whole reading.
 */

import { readingLemma, readingSpelling } from "@earlytexts/corpus/wire";
import type { Reading } from "@earlytexts/corpus/wire";
import {
  type ArtefactFiles,
  CAP_BIT,
  type Postings,
  readingOf,
  type Vocab,
} from "../artefacts.ts";
import {
  DICTIONARY_BIN,
  DICTIONARY_JSON,
  type DictionaryEntry,
  type DictionaryIndex,
  type ListLevel,
  type ListRef,
  POSITION_BITS,
  POSTINGS_FILES,
  POSTINGS_ORIGINAL,
  RESOLVED_BIT,
  shardOf,
} from "../queryIndex.ts";

/** Dictionary shards: small enough to read per lookup, few enough to index. */
export const SHARDS = 512;

const encoder = new TextEncoder();

/** The query index's files, from the vocabulary and the two postings tables. */
export const buildQueryIndex = (
  vocab: Vocab,
  postings: Postings,
  overlay: Postings,
): ArtefactFiles => {
  const entries = new Map<string, DictionaryEntry>();
  const entry = (key: string): DictionaryEntry => {
    let found = entries.get(key);
    if (found === undefined) entries.set(key, found = {});
    return found;
  };
  const original = writer();

  // A surface's own occurrences, and what its default reading folds to.
  const exact = writer();
  vocab.surfaces.forEach((surface, id) => {
    const reading = vocab.readings[id][0];
    const e = entry(surface);
    e.surface = [
      id,
      reading[0].spelling,
      reading[0].lemma,
      readingSpelling(reading),
      readingLemma(reading),
    ];
    e.exact = [
      ...exact.add(slice(postings, id)),
      ...original.add(slice(overlay, id)),
    ];
  });

  const files: ArtefactFiles = new Map([[POSTINGS_FILES.exact, exact.bytes()]]);
  for (const level of ["spelling", "lemma"] as const) {
    const lists = writer();
    for (const [key, members] of buckets(vocab, level)) {
      const resolves = resolvesTo(vocab, level, key);
      entry(key)[level] = {
        list: [
          ...lists.add(merge(postings, members, resolves)),
          ...original.add(merge(overlay, members, resolves)),
        ] as ListRef,
        members,
      };
    }
    files.set(POSTINGS_FILES[level], lists.bytes());
  }
  files.set(POSTINGS_ORIGINAL, original.bytes());

  // The dictionary, sharded by key.
  const shards: Record<string, DictionaryEntry>[] = Array.from(
    { length: SHARDS },
    () => ({}),
  );
  for (const [key, e] of entries) shards[shardOf(key, SHARDS)][key] = e;
  const parts = shards.map((shard) => encoder.encode(JSON.stringify(shard)));
  const offsets = [0];
  for (const part of parts) {
    offsets.push(offsets[offsets.length - 1] + part.length);
  }
  const index: DictionaryIndex = {
    offsets,
    multiword: vocab.surfaces.filter((surface) => surface.includes(" ")),
  };
  files.set(DICTIONARY_BIN, concat(parts, offsets[SHARDS]));
  files.set(DICTIONARY_JSON, encoder.encode(JSON.stringify(index)));
  return files;
};

type Level = Exclude<ListLevel, "exact">;

/** A word's field at a level, and a whole reading's. */
const wordOf = (level: Level) => level === "spelling" ? "spelling" : "lemma";
const wholeOf = (level: Level): (reading: Reading) => string =>
  level === "spelling" ? readingSpelling : readingLemma;

/**
 * Every key at a level and its member surfaces (ascending): the one-word keys
 * (each word of each reading), then the multi-word keys (each whole reading of
 * more than one word).
 */
const buckets = (vocab: Vocab, level: Level): Map<string, number[]> => {
  const field = wordOf(level);
  const whole = wholeOf(level);
  const words = new Map<string, number[]>();
  const wholes = new Set<string>();
  vocab.readings.forEach((readings, id) => {
    for (const reading of readings) {
      for (const word of reading) {
        const key = word[field]; // a reading's words never contain a space
        const members = words.get(key);
        if (members === undefined) words.set(key, [id]);
        else if (members[members.length - 1] !== id) members.push(id);
      }
      if (reading.length > 1) wholes.add(whole(reading));
    }
  });
  const out = new Map(words);
  for (const key of wholes) {
    const first = words.get(key.split(" ")[0]) ?? [];
    out.set(
      key,
      first.filter((id) => vocab.readings[id].some((r) => whole(r) === key)),
    );
  }
  return out;
};

/** Whether an occurrence (surface id, stored reading) resolved to `key`. */
const resolvesTo = (vocab: Vocab, level: Level, key: string) => {
  const field = wordOf(level);
  const whole = wholeOf(level);
  return key.includes(" ")
    ? (id: number, reading: number) =>
      whole(readingOf(vocab, id, reading)) === key
    : (id: number, reading: number) =>
      readingOf(vocab, id, reading).some((word) => word[field] === key);
};

/** One surface's (unit, position) pairs, as stored (already sorted). */
const slice = (postings: Postings, id: number): Uint32Array =>
  postings.pairs.subarray(
    postings.offsets[id] * 2,
    postings.offsets[id + 1] * 2,
  );

/**
 * The members' occurrences as one list sorted by unit, then position, each
 * position word carrying its capital flag and its resolved flag.
 */
const merge = (
  postings: Postings,
  members: number[],
  resolves: (id: number, reading: number) => boolean,
): Uint32Array => {
  let total = 0;
  for (const id of members) {
    total += postings.offsets[id + 1] - postings.offsets[id];
  }
  // Each occurrence as one sortable number: (unit, position) then two flag
  // bits below them, exact in a double for any corpus this size or 40 times it.
  const keys = new Float64Array(total);
  let k = 0;
  for (const id of members) {
    for (let p = postings.offsets[id]; p < postings.offsets[id + 1]; p++) {
      const word = postings.pairs[p * 2 + 1];
      const flags = (word >= CAP_BIT ? 2 : 0) +
        (resolves(id, postings.readings[p]) ? 1 : 0);
      keys[k++] = (postings.pairs[p * 2] * 2 ** 30 + (word & POSITION_BITS)) *
          4 + flags;
    }
  }
  keys.sort();
  const out = new Uint32Array(total * 2);
  for (let i = 0; i < total; i++) {
    const flags = keys[i] % 4;
    const rest = (keys[i] - flags) / 4;
    const position = rest % 2 ** 30;
    out[i * 2] = (rest - position) / 2 ** 30;
    out[i * 2 + 1] = (position + (flags & 2 ? CAP_BIT : 0) +
      (flags & 1 ? RESOLVED_BIT : 0)) >>> 0;
  }
  return out;
};

/** Appends lists to one file, giving each one's byte range. */
const writer = () => {
  const parts: Uint32Array[] = [];
  let at = 0;
  return {
    add: (list: Uint32Array): [number, number] => {
      parts.push(list);
      const range: [number, number] = [at, list.byteLength];
      at += list.byteLength;
      return range;
    },
    bytes: (): Uint8Array =>
      concat(
        parts.map((p) => new Uint8Array(p.buffer, p.byteOffset, p.byteLength)),
        at,
      ),
  };
};

const concat = (parts: Uint8Array[], length: number): Uint8Array => {
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};
