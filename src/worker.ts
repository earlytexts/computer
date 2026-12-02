/**
 * Cloudflare Workers entry point: the same REST + MCP routes as main.ts, served
 * from a build's artefacts in R2 rather than from disk.
 *
 * Per isolate, the first request builds the `Computer` (reading nothing yet;
 * every table loads on first use and stays for the isolate's life) over the R2
 * binding, prefixed with the deploy's BUILD_ID and fronted by the data centre's
 * Cache API. The reading routes and the catalogue send their pre-rendered pages
 * gzipped as stored; Workers decodes them for any client that does not take
 * gzip. Nothing reads the whole postings index (a Worker has 128 MB): keywords
 * and the collocation totals sum the count tables (see serve/counts.ts).
 *
 * Successful GET responses are cached whole, keyed by URL and BUILD_ID: a
 * build's answers never change, so they are kept at the edge for a day while
 * clients still see the usual short max-age. Rate limiting is the Workers
 * rate-limiting binding, keyed by `cf-connecting-ip` (see server.ts).
 *
 * The cache is per data centre and works on `*.workers.dev` as well as a custom
 * domain (each host has its own entries). It survives redeploys of the same
 * BUILD_ID. Every response names its build in `x-build-id`.
 */

import { cachedBlobs, type CacheLike, r2Blobs } from "./core/blobs.ts";
import { serveCore } from "./core/mod.ts";
import { type WorkerEnv, workerOptions } from "./config.ts";
import { createHandler } from "./server.ts";

/** The slice of the Workers execution context the entry point uses. */
export type WorkerContext = {
  waitUntil: (promise: Promise<unknown>) => void;
};

export type Worker = {
  fetch: (
    req: Request,
    env: WorkerEnv,
    ctx: WorkerContext,
  ) => Promise<Response>;
};

/**
 * A Worker over the cache `openCache` opens (the real one opens a named Cache
 * API cache; tests pass an in-memory one).
 */
export const createWorker = (openCache: () => Promise<CacheLike>): Worker => {
  const cache = lazyCache(openCache);
  let current: Instance | undefined;
  const instance = (env: WorkerEnv): Instance => {
    const { buildId, prefix } = workerOptions(env);
    if (current?.buildId !== buildId) {
      current = { buildId, handle: handlerFor(env, prefix, buildId, cache) };
    }
    return current;
  };
  return {
    fetch: async (req, env, ctx) => {
      const { buildId, handle } = instance(env);
      if (req.method !== "GET") return named(await handle(req), buildId);
      const key = responseKey(req.url, buildId);
      const hit = await cache.match(key);
      if (hit !== undefined) return named(fromCache(hit), buildId);
      const response = await handle(req);
      if (response.status === 200) {
        ctx.waitUntil(cache.put(key, toCache(response)).catch(() => {}));
      }
      return named(response, buildId);
    },
  };
};

type Instance = {
  buildId: string;
  handle: (req: Request) => Promise<Response>;
};

/** The request handler for one build: the computer over cached R2 reads. */
const handlerFor = (
  env: WorkerEnv,
  prefix: string,
  buildId: string,
  cache: CacheLike,
): (req: Request) => Promise<Response> => {
  const blobs = cachedBlobs(r2Blobs(env.ARTEFACTS, prefix), cache, buildId);
  const { computer, pages } = serveCore(blobs);
  const limiter = env.RATE_LIMITER;
  return createHandler({
    computer,
    pages,
    decodesGzip: true,
    limit: limiter === undefined
      ? undefined
      : async (key) => (await limiter.limit({ key })).success,
  });
};

/** A CacheLike that opens the real cache on first use. */
const lazyCache = (open: () => Promise<CacheLike>): CacheLike => {
  let opened: Promise<CacheLike> | undefined;
  const cache = () => opened ??= open();
  return {
    match: async (request) => (await cache()).match(request),
    put: async (request, response) => (await cache()).put(request, response),
  };
};

/** The cache key for a whole response: its URL, namespaced by build. */
const responseKey = (url: string, buildId: string): Request => {
  const keyed = new URL(url);
  keyed.searchParams.set("__build", buildId);
  return new Request(keyed);
};

const EDGE_TTL = "public, max-age=86400";
const CLIENT_CACHE_CONTROL = "x-client-cache-control";

/** The copy kept at the edge: a day's TTL, remembering the client's header. */
const toCache = (response: Response): Response => {
  const copy = response.clone();
  const headers = new Headers(copy.headers);
  headers.set(CLIENT_CACHE_CONTROL, headers.get("cache-control") ?? "");
  headers.set("cache-control", EDGE_TTL);
  return rewrap(copy, headers);
};

/** A cached response as the client should see it: its original cache-control. */
const fromCache = (hit: Response): Response => {
  const headers = new Headers(hit.headers);
  headers.set("cache-control", headers.get(CLIENT_CACHE_CONTROL) ?? "");
  headers.delete(CLIENT_CACHE_CONTROL);
  return rewrap(hit, headers);
};

/**
 * A response carrying the build it came from (`x-build-id`): the sites key
 * their own page caches on it, so a new build supersedes their pages too.
 */
const named = (response: Response, buildId: string): Response => {
  const headers = new Headers(response.headers);
  headers.set(BUILD_HEADER, buildId);
  return rewrap(response, headers);
};

const BUILD_HEADER = "x-build-id";

/**
 * A response's body under new headers. A body that is already encoded (a
 * gzipped page) must stay marked `encodeBody: "manual"`, or Workers would
 * compress it a second time.
 */
const rewrap = (response: Response, headers: Headers): Response =>
  new Response(response.body, {
    status: response.status,
    headers,
    ...(headers.has("content-encoding") ? { encodeBody: "manual" } : {}),
  } as ResponseInit);

// Last, not first: the default export runs createWorker at module evaluation,
// so every helper above must already be initialised.
export default createWorker(() => caches.open("computer"));
