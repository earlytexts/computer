/**
 * The Blobs port's in-memory, R2, and Cache API implementations (the
 * filesystem one is io_test's). Each must honour the same contract: absent →
 * null, ranges as fresh aligned copies, text decoded from bytes. R2 and the
 * cache are faked structurally — the shapes blobs.ts declares — so these run
 * without Cloudflare's runtime.
 */

import { assertEquals } from "@std/assert";
import {
  cachedBlobs,
  type CacheLike,
  memoryBlobs,
  r2Blobs,
  type R2BucketLike,
} from "../src/core/blobs.ts";

const encoder = new TextEncoder();
const bytes = (text: string): Uint8Array => encoder.encode(text);

/** A fake R2 bucket over a key → bytes map, recording every get. */
const fakeBucket = (files: Record<string, string>) => {
  const calls: { key: string; range?: { offset: number; length: number } }[] =
    [];
  const bucket: R2BucketLike = {
    get: (key, options) => {
      calls.push({ key, range: options?.range });
      const value = files[key];
      if (value === undefined) return Promise.resolve(null);
      const all = bytes(value);
      const range = options?.range;
      const slice = range === undefined
        ? all
        : all.slice(range.offset, range.offset + range.length);
      return Promise.resolve({
        arrayBuffer: () => Promise.resolve(slice.slice().buffer),
      });
    },
  };
  return { bucket, calls };
};

/** A fake Cache API over a URL → body map; `failPuts` makes every put reject. */
const fakeCache = (failPuts = false) => {
  const entries = new Map<string, Uint8Array>();
  const cache: CacheLike = {
    match: (request) => {
      const body = entries.get(request.url);
      return Promise.resolve(
        body === undefined ? undefined : new Response(body.slice()),
      );
    },
    put: async (request, response) => {
      if (failPuts) throw new Error("cache unavailable");
      entries.set(request.url, new Uint8Array(await response.arrayBuffer()));
    },
  };
  return { cache, entries };
};

/** Let fire-and-forget cache writes settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

Deno.test("memoryBlobs reads whole objects, text, and ranges, null when absent", async () => {
  const blobs = memoryBlobs(() => new Map([["a.txt", bytes("hello")]]));
  assertEquals(await blobs.get("a.txt"), bytes("hello"));
  assertEquals(await blobs.getText("a.txt"), "hello");
  assertEquals(await blobs.getRange("a.txt", 1, 3), bytes("ell"));
  assertEquals(await blobs.get("b.txt"), null);
  assertEquals(await blobs.getText("b.txt"), null);
  assertEquals(await blobs.getRange("b.txt", 0, 1), null);
});

Deno.test("r2Blobs reads under its build prefix, by range where asked", async () => {
  const { bucket, calls } = fakeBucket({ "builds/b1/a.txt": "hello" });
  const blobs = r2Blobs(bucket, "builds/b1/");
  assertEquals(await blobs.getText("a.txt"), "hello");
  assertEquals(await blobs.getRange("a.txt", 1, 3), bytes("ell"));
  assertEquals(await blobs.get("missing"), null);
  assertEquals(calls, [
    { key: "builds/b1/a.txt", range: undefined },
    { key: "builds/b1/a.txt", range: { offset: 1, length: 3 } },
    { key: "builds/b1/missing", range: undefined },
  ]);
});

Deno.test("cachedBlobs reads through once, then serves from the cache", async () => {
  const { bucket, calls } = fakeBucket({ "p/a.txt": "hello" });
  const { cache, entries } = fakeCache();
  const blobs = cachedBlobs(r2Blobs(bucket, "p/"), cache, "build 1");
  assertEquals(await blobs.getText("a.txt"), "hello");
  assertEquals(await blobs.getRange("a.txt", 1, 3), bytes("ell"));
  await settle();
  // Both reads were stored, keyed by namespace, key, and range.
  assertEquals([...entries.keys()], [
    "https://artefacts.invalid/build%201/a.txt",
    "https://artefacts.invalid/build%201/a.txt?range=1-3",
  ]);
  // Repeats are cache hits: the bucket is not asked again.
  assertEquals(await blobs.get("a.txt"), bytes("hello"));
  assertEquals(await blobs.getRange("a.txt", 1, 3), bytes("ell"));
  assertEquals(calls.length, 2);
});

Deno.test("cachedBlobs does not cache absence, and survives a failing cache", async () => {
  const { bucket, calls } = fakeBucket({ "p/a.txt": "hello" });
  const absent = fakeCache();
  const blobs = cachedBlobs(r2Blobs(bucket, "p/"), absent.cache, "b");
  assertEquals(await blobs.get("missing"), null);
  await settle();
  assertEquals(absent.entries.size, 0);

  // A cache whose writes fail costs only the caching, never the read.
  const broken = cachedBlobs(r2Blobs(bucket, "p/"), fakeCache(true).cache, "b");
  assertEquals(await broken.getText("a.txt"), "hello");
  assertEquals(await broken.getText("a.txt"), "hello");
  await settle();
  assertEquals(calls.filter((c) => c.key === "p/a.txt").length, 2);
});
