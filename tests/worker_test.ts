/**
 * The Workers entry point (src/worker.ts), driven in-process with its bindings
 * faked: an R2 bucket over the built test artefacts under a build prefix, a
 * Cache API, an execution context, and the rate-limiting binding. These pin
 * what the Worker adds over createHandler — the build prefix, whole-response
 * caching keyed by build (successes only), and the binding-backed rate limit. `wrangler dev` covers the real runtime.
 */

import { assert, assertEquals, assertRejects } from "@std/assert";
import type { CacheLike, R2BucketLike } from "../src/core/blobs.ts";
import type { WorkerEnv } from "../src/config.ts";
import worker, { createWorker, type WorkerContext } from "../src/worker.ts";
import { testData } from "./helpers.ts";
import { gunzip } from "../src/core/pages.ts";

/** A fake R2 bucket serving the test artefacts under `builds/<id>/`. */
const bucketFor = async (buildId: string) => {
  const { files } = await testData();
  const prefix = `builds/${buildId}/`;
  let reads = 0;
  const bucket: R2BucketLike = {
    get: (key, options) => {
      reads++;
      const bytes = key.startsWith(prefix)
        ? files.get(key.slice(prefix.length))
        : undefined;
      if (bytes === undefined) return Promise.resolve(null);
      const range = options?.range;
      const slice = range === undefined
        ? bytes.slice()
        : bytes.slice(range.offset, range.offset + range.length);
      return Promise.resolve({
        arrayBuffer: () => Promise.resolve(slice.buffer),
      });
    },
  };
  return { bucket, reads: () => reads };
};

/** An in-memory Cache API (keyed by URL), with an optional failing put. */
const memoryCache = (
  failPuts = false,
): CacheLike & { size: () => number } => {
  const entries = new Map<string, Response>();
  return {
    size: () => entries.size,
    match: (request) =>
      Promise.resolve(entries.get(request.url)?.clone() ?? undefined),
    put: (request, response) => {
      if (failPuts) return Promise.reject(new Error("cache unavailable"));
      entries.set(request.url, response);
      return Promise.resolve();
    },
  };
};

/** An execution context whose waitUntil work can be awaited. */
const context = () => {
  const pending: Promise<unknown>[] = [];
  const ctx: WorkerContext = { waitUntil: (p) => void pending.push(p) };
  return { ctx, settle: () => Promise.all(pending) };
};

const get = (path: string, headers: Record<string, string> = {}) =>
  new Request(`https://api.example${path}`, { headers });

/** A response's JSON, decoded first when it went out gzipped. */
const json = async (response: Response) => {
  const bytes = new Uint8Array(await response.arrayBuffer());
  return JSON.parse(new TextDecoder().decode(
    response.headers.get("content-encoding") === "gzip"
      ? await gunzip(bytes)
      : bytes,
  ));
};

Deno.test("the worker serves a build from R2 and caches whole responses", async () => {
  const { bucket, reads } = await bucketFor("b1");
  const env: WorkerEnv = { ARTEFACTS: bucket, BUILD_ID: "b1" };
  const w = createWorker(() => Promise.resolve(memoryCache()));
  const { ctx, settle } = context();

  const first = await w.fetch(get("/catalogue"), env, ctx);
  assertEquals(first.status, 200);
  const body = await json(first);
  assert(body.authors.length > 0);
  await settle();

  // The same URL again is a whole-response cache hit: no further R2 reads,
  // and the client sees the route's own short cache lifetime.
  const before = reads();
  const second = await w.fetch(get("/catalogue"), env, ctx);
  assertEquals(await json(second), body);
  assertEquals(reads(), before);
  assertEquals(second.headers.get("cache-control"), "public, max-age=300");
  assertEquals(second.headers.get("x-client-cache-control"), null);

  // Search reads the index by range from the same build.
  const search = await w.fetch(get("/search?q=liberty"), env, ctx);
  assertEquals(search.status, 200);
  assert((await search.json()).total > 0);
});

Deno.test("the worker answers the tallies from the count tables and caches only successes", async () => {
  const { bucket } = await bucketFor("b2");
  const env: WorkerEnv = { ARTEFACTS: bucket, BUILD_ID: "b2" };
  const cache = memoryCache();
  const w = createWorker(() => Promise.resolve(cache));
  const { ctx, settle } = context();
  for (
    const path of [
      "/keywords?author=test&work=tw&min=1",
      "/collocations?q=liberty&min=1",
    ]
  ) {
    const response = await w.fetch(get(path), env, ctx);
    assertEquals(response.status, 200, path);
    assert((await response.json()).total > 0, path);
  }
  await settle();
  // A failure is not cached (the cache also holds the R2 reads, which a
  // second miss on the same route does not repeat).
  await (await w.fetch(get("/edition/nobody/else"), env, ctx)).body?.cancel();
  await settle();
  const cached = cache.size();
  const missing = await w.fetch(get("/edition/nobody/nothing"), env, ctx);
  assertEquals(missing.status, 404);
  await missing.body?.cancel();
  await settle();
  assertEquals(cache.size(), cached);
});

Deno.test("the worker passes non-GET requests (MCP) straight through", async () => {
  const { bucket } = await bucketFor("b3");
  const env: WorkerEnv = { ARTEFACTS: bucket, BUILD_ID: "b3" };
  const w = createWorker(() => Promise.resolve(memoryCache()));
  const response = await w.fetch(
    new Request("https://api.example/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
    env,
    context().ctx,
  );
  assertEquals(response.status, 200);
  assert((await response.json()).result.tools.length > 0);
});

Deno.test("the worker rate-limits through the binding, keyed by cf-connecting-ip", async () => {
  const { bucket } = await bucketFor("b4");
  const keys: string[] = [];
  const env: WorkerEnv = {
    ARTEFACTS: bucket,
    BUILD_ID: "b4",
    RATE_LIMITER: {
      limit: ({ key }) => {
        keys.push(key);
        return Promise.resolve({ success: key !== "203.0.113.9" });
      },
    },
  };
  // A cache whose writes fail: the response is still served.
  const w = createWorker(() => Promise.resolve(memoryCache(true)));
  const { ctx, settle } = context();
  const ok = await w.fetch(
    get("/catalogue", { "cf-connecting-ip": "203.0.113.1" }),
    env,
    ctx,
  );
  assertEquals(ok.status, 200);
  await ok.body?.cancel();
  const refused = await w.fetch(
    get("/", { "cf-connecting-ip": "203.0.113.9" }),
    env,
    ctx,
  );
  assertEquals(refused.status, 429);
  await refused.body?.cancel();
  await settle();
  assertEquals(keys, ["203.0.113.1", "203.0.113.9"]);
});

Deno.test("the worker names its build on every response", async () => {
  // The sites key their page caches on it (see web/ui's pageCache.ts).
  const { bucket } = await bucketFor("b7");
  const env: WorkerEnv = { ARTEFACTS: bucket, BUILD_ID: "b7" };
  const w = createWorker(() => Promise.resolve(memoryCache()));
  const { ctx, settle } = context();
  const requests = [
    get("/"),
    get("/"), // now a cache hit
    get("/edition/nobody/nothing"), // an error
    new Request("https://api.example/mcp", { method: "POST", body: "{}" }),
  ];
  for (const request of requests) {
    const response = await w.fetch(request, env, ctx);
    assertEquals(response.headers.get("x-build-id"), "b7", request.url);
    await response.body?.cancel();
    await settle();
  }
});

Deno.test("the worker switches build with BUILD_ID, and requires one", async () => {
  const w = createWorker(() => Promise.resolve(memoryCache()));
  const { ctx } = context();
  const a = await bucketFor("b5");
  const b = await bucketFor("b6");
  const first = await w.fetch(
    get("/catalogue"),
    { ARTEFACTS: a.bucket, BUILD_ID: "b5" },
    ctx,
  );
  assertEquals(first.status, 200);
  await first.body?.cancel();
  // A new build ID reads from its own prefix (b5's bucket would have nothing).
  const second = await w.fetch(
    get("/catalogue"),
    { ARTEFACTS: b.bucket, BUILD_ID: "b6" },
    ctx,
  );
  assertEquals(second.status, 200);
  await second.body?.cancel();
  assert(b.reads() > 0);
  await assertRejects(
    () => w.fetch(get("/catalogue"), { ARTEFACTS: a.bucket }, ctx),
    Error,
    "BUILD_ID is not set",
  );
});

Deno.test("the default export uses the runtime's Cache API", async () => {
  const buildId = `test-${crypto.randomUUID()}`;
  const { bucket } = await bucketFor(buildId);
  const { ctx, settle } = context();
  try {
    const response = await worker.fetch(
      get("/catalogue"),
      { ARTEFACTS: bucket, BUILD_ID: buildId },
      ctx,
    );
    assertEquals(response.status, 200);
    await response.body?.cancel();
    await settle();
  } finally {
    await caches.delete("computer");
  }
});

Deno.test("the worker sends reading pages gzipped as stored, cached or not", async () => {
  const { bucket } = await bucketFor("b1");
  const env: WorkerEnv = { ARTEFACTS: bucket, BUILD_ID: "b1" };
  const w = createWorker(() => Promise.resolve(memoryCache()));
  const { ctx, settle } = context();
  // Workers decodes for a client that does not take gzip, so the Worker sends
  // the stored bytes to every client, marked for the runtime to pass through.
  const first = await w.fetch(get("/authors/test/tw/1"), env, ctx);
  assertEquals(first.headers.get("content-encoding"), "gzip");
  const body = await json(first);
  assertEquals(body.section.path, ["1"]);
  await settle();
  const second = await w.fetch(get("/authors/test/tw/1"), env, ctx);
  assertEquals(second.headers.get("content-encoding"), "gzip");
  assertEquals(await json(second), body);
});
