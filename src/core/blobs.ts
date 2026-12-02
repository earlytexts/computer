/**
 * The serve side's one storage port: read-only access to the artefacts by key
 * (a path relative to the artefacts root, such as `postings.bin` or
 * `editions/hume/thn/1739/blocks.jsonl`). The serve path never lists, writes, or
 * rebuilds; it only reads whole objects or byte ranges of them, which is all R2
 * offers cheaply and all a Worker can afford.
 *
 * Three implementations, one contract (absent → null, never a throw):
 *   - memoryBlobs, over a path → bytes map (the tests);
 *   - fsBlobs, over a directory on disk (io.ts, the local entry points);
 *   - r2Blobs, over an R2 bucket binding under a build prefix (worker.ts),
 *     optionally wrapped in cachedBlobs to keep reads in the data centre's
 *     Cache API.
 *
 * This module is pure of any runtime: it touches neither the filesystem nor a
 * Workers global, so the Worker bundle can import it without node compat.
 */

/** Read-only access to the artefacts by key. */
export type Blobs = {
  /** The whole object, or null when absent. */
  get: (key: string) => Promise<Uint8Array | null>;
  /** The whole object decoded as UTF-8, or null when absent. */
  getText: (key: string) => Promise<string | null>;
  /**
   * `length` bytes from `offset`, or null when the object is absent. Short when
   * the object ends sooner. The bytes are a fresh copy starting at offset 0 of
   * their buffer, so a Uint32Array view over them is always aligned.
   */
  getRange: (
    key: string,
    offset: number,
    length: number,
  ) => Promise<Uint8Array | null>;
};

/** Bytes (or text) that must exist: a missing artefact is a broken build. */
export const required = <T>(key: string, value: T | null): T => {
  if (value === null) {
    throw new Error(`artefact ${key} is missing (rebuild the artefacts)`);
  }
  return value;
};

/**
 * Byte ranges of one object, each as its own bytes (in the order given), read
 * in as few requests as sit within `gap` bytes of each other: neighbouring
 * ranges are read as one span (the gap read and discarded) and sliced. At most
 * `maxReads` requests are made (a Worker's subrequests are capped): while the
 * spans are more, the gap doubles.
 */
export const readRanges = async (
  blobs: Blobs,
  key: string,
  ranges: [offset: number, length: number][],
  gap: number,
  maxReads: number,
): Promise<Uint8Array[]> => {
  const order = ranges.map((_, i) => i)
    .sort((a, b) => ranges[a][0] - ranges[b][0]);
  let spans = spansOf(ranges, order, gap);
  while (spans.length > maxReads) {
    gap *= 2;
    spans = spansOf(ranges, order, gap);
  }
  const out: Uint8Array[] = new Array(ranges.length);
  await Promise.all(spans.map(async (span) => {
    const bytes = required(
      key,
      await blobs.getRange(key, span.start, span.end - span.start),
    );
    for (const i of span.members) {
      const at = ranges[i][0] - span.start;
      out[i] = bytes.subarray(at, at + ranges[i][1]);
    }
  }));
  return out;
};

type Span = { start: number; end: number; members: number[] };

/** Ranges (visited in offset order) grouped into spans `gap` apart or more. */
const spansOf = (
  ranges: [number, number][],
  order: number[],
  gap: number,
): Span[] => {
  const spans: Span[] = [];
  for (const i of order) {
    const [offset, length] = ranges[i];
    const last = spans[spans.length - 1];
    if (last !== undefined && offset <= last.end + gap) {
      last.end = Math.max(last.end, offset + length);
      last.members.push(i);
    } else spans.push({ start: offset, end: offset + length, members: [i] });
  }
  return spans;
};

const decoder = new TextDecoder();

/** Derive getText from get, for implementations with no cheaper text path. */
const withText = (blobs: Omit<Blobs, "getText">): Blobs => ({
  ...blobs,
  getText: async (key) => {
    const bytes = await blobs.get(key);
    return bytes === null ? null : decoder.decode(bytes);
  },
});

/* ------------------------------- memory ------------------------------- */

/**
 * Blobs over an in-memory path → bytes map. `files` is a function so a test
 * harness can swap the map underneath (a rebuild replaces it whole).
 */
export const memoryBlobs = (files: () => Map<string, Uint8Array>): Blobs =>
  withText({
    get: (key) => Promise.resolve(files().get(key) ?? null),
    getRange: (key, offset, length) => {
      const bytes = files().get(key);
      return Promise.resolve(
        bytes === undefined ? null : bytes.slice(offset, offset + length),
      );
    },
  });

/* --------------------------------- R2 --------------------------------- */

/**
 * The slice of the Workers R2 binding this module uses, typed structurally so
 * neither the Deno typecheck nor the tests need Cloudflare's type package.
 */
export type R2BucketLike = {
  get: (
    key: string,
    options?: { range?: { offset: number; length: number } },
  ) => Promise<{ arrayBuffer: () => Promise<ArrayBuffer> } | null>;
};

/**
 * Blobs over an R2 bucket, every key under `prefix` (a build's
 * `builds/<buildId>/`), so one bucket holds many builds side by side.
 */
export const r2Blobs = (bucket: R2BucketLike, prefix: string): Blobs => {
  const read = async (
    key: string,
    range?: { offset: number; length: number },
  ): Promise<Uint8Array | null> => {
    const object = await bucket.get(`${prefix}${key}`, { range });
    return object === null ? null : new Uint8Array(await object.arrayBuffer());
  };
  return withText({
    get: (key) => read(key),
    getRange: (key, offset, length) => read(key, { offset, length }),
  });
};

/* -------------------------------- cache ------------------------------- */

/** The slice of the web Cache API this module uses (Workers and Deno alike). */
export type CacheLike = {
  match: (request: Request) => Promise<Response | undefined>;
  put: (request: Request, response: Response) => Promise<void>;
};

/**
 * Wrap a Blobs in a Cache API layer: each object or range is looked up in the
 * cache first and stored there after a miss. `namespace` must change whenever
 * the bytes can (worker.ts passes the build ID), so entries never need
 * invalidating and are kept for a long time. Absent objects are not cached.
 * Writes are fire-and-forget: a failed put costs a later miss, nothing more.
 */
export const cachedBlobs = (
  inner: Blobs,
  cache: CacheLike,
  namespace: string,
): Blobs => {
  const through = async (
    url: string,
    read: () => Promise<Uint8Array | null>,
  ): Promise<Uint8Array | null> => {
    const request = new Request(url);
    const hit = await cache.match(request);
    if (hit !== undefined) return new Uint8Array(await hit.arrayBuffer());
    const bytes = await read();
    if (bytes !== null) {
      cache.put(
        request,
        new Response(bytes.slice(), {
          headers: { "cache-control": "public, max-age=31536000, immutable" },
        }),
      ).catch(() => {});
    }
    return bytes;
  };
  const base = `https://artefacts.invalid/${encodeURIComponent(namespace)}/`;
  return withText({
    get: (key) => through(`${base}${key}`, () => inner.get(key)),
    getRange: (key, offset, length) =>
      through(
        `${base}${key}?range=${offset}-${length}`,
        () => inner.getRange(key, offset, length),
      ),
  });
};
