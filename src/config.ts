/**
 * Environment configuration for the entry points, in one place so the doers
 * (build.ts, main.ts, stdio.ts, worker.ts) carry no env-reading of their own.
 *
 * The local entry points read `Deno.env`. Defaults are resolved relative to
 * this file: the corpus is a sibling of the computer directory (`../corpus`),
 * the artefacts live inside it (`./artefacts`). Both can be overridden by
 * environment variable.
 *
 * The Worker reads its bindings instead (workerOptions): nothing here touches
 * `Deno` at import time, so the Worker bundle can import this module.
 */

import type { R2BucketLike } from "./core/blobs.ts";

const env = (name: string): string | undefined => {
  const value = Deno.env.get(name);
  return value === undefined || value === "" ? undefined : value;
};

/** Absolute path resolved relative to this module (src/). */
const fromHere = (relative: string): string =>
  decodeURIComponent(new URL(relative, import.meta.url).pathname);

/** The corpus directory: `$CORPUS_DIR`, else `../corpus` (sibling of computer). */
export const corpusDir = (): string =>
  env("CORPUS_DIR") ?? fromHere("../../corpus");

/** The artefacts directory: `$ARTEFACTS_DIR`, else `./artefacts` in computer. */
export const artefactsDir = (): string =>
  env("ARTEFACTS_DIR") ?? fromHere("../artefacts");

/** HTTP server options for main.ts, all from the environment with defaults. */
export const serverOptions = (): {
  port: number;
  rateLimit: { ratePerSecond: number; burst: number };
} => ({
  port: Number(env("PORT") ?? 8420),
  rateLimit: {
    ratePerSecond: Number(env("RATE_LIMIT_RPS") ?? 20),
    burst: Number(env("RATE_LIMIT_BURST") ?? 100),
  },
});

/** The bindings wrangler.jsonc gives the computer Worker. */
export type WorkerEnv = {
  /** The artefacts bucket (every build, under `builds/<buildId>/`). */
  ARTEFACTS: R2BucketLike;
  /** The build this deploy serves; CI sets it with `--var BUILD_ID:<id>`. */
  BUILD_ID?: string;
  /** The Workers rate-limiting binding (absent under some local setups). */
  RATE_LIMITER?: {
    limit: (options: { key: string }) => Promise<{ success: boolean }>;
  };
};

/** The Worker's settings, from its bindings. Throws when BUILD_ID is unset,
 * since there is no sensible build to default to. */
export const workerOptions = (env: WorkerEnv): {
  buildId: string;
  prefix: string;
} => {
  const buildId = env.BUILD_ID;
  if (buildId === undefined || buildId === "") {
    throw new Error("BUILD_ID is not set: deploy with --var BUILD_ID:<id>");
  }
  return { buildId, prefix: `builds/${buildId}/` };
};
