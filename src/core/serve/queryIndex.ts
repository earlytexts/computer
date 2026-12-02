/**
 * Read the query index (see ../queryIndex.ts): the dictionary's index once per
 * instance, its shards as keys are looked up (kept under a small LRU), and the
 * postings lists by byte range.
 */

import { type Blobs, required } from "../blobs.ts";
import { uint32s } from "../artefacts.ts";
import {
  DICTIONARY_BIN,
  DICTIONARY_JSON,
  type DictionaryEntry,
  type DictionaryIndex,
  POSTINGS_FILES,
  POSTINGS_ORIGINAL,
  type QueryIndexReader,
  shardOf,
} from "../queryIndex.ts";
import { lru, once } from "./memo.ts";

const EMPTY = new Uint32Array(0);
const decoder = new TextDecoder();

export const createQueryIndex = (
  blobs: Blobs,
  maxShards = 64,
): QueryIndexReader => {
  const index = once(async (): Promise<DictionaryIndex> =>
    JSON.parse(required(DICTIONARY_JSON, await blobs.getText(DICTIONARY_JSON)))
  );
  const shards = lru<Record<string, DictionaryEntry>>(maxShards);
  const shard = (s: number, offsets: number[]) =>
    shards(String(s), async () => {
      const bytes = await blobs.getRange(
        DICTIONARY_BIN,
        offsets[s],
        offsets[s + 1] - offsets[s],
      );
      return JSON.parse(decoder.decode(required(DICTIONARY_BIN, bytes)));
    });

  return {
    entry: async (key) => {
      const { offsets } = await index();
      const entries = await shard(shardOf(key, offsets.length - 1), offsets);
      return Object.hasOwn(entries, key) ? entries[key] : undefined;
    },
    multiword: once(async () => {
      const surfaces = new Set((await index()).multiword);
      let longest = 1;
      for (const surface of surfaces) {
        longest = Math.max(longest, surface.split(" ").length);
      }
      return { surfaces, longest };
    }),
    list: async (level, ref, version) => {
      const [key, offset, length] = version === "edited"
        ? [POSTINGS_FILES[level], ref[0], ref[1]]
        : [POSTINGS_ORIGINAL, ref[2], ref[3]];
      if (length === 0) return EMPTY;
      return uint32s(required(key, await blobs.getRange(key, offset, length)));
    },
  };
};
