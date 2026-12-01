/**
 * Mirror the local artefacts directory into the simulated R2 bucket of a
 * running `wrangler dev` (`deno task worker:dev`), as build "local", so the
 * Worker can be exercised against the real artefacts. Uses the local explorer
 * API that `wrangler dev` serves; the state persists in `.wrangler/`, so this
 * needs re-running only after a rebuild.
 *
 *   deno task worker:seed [base URL, default http://localhost:8787]
 */

import { artefactsDir } from "../src/config.ts";

const BUCKET = "earlytexts-computer";
const PREFIX = "builds/local/";
const CONCURRENCY = 16;

const base = Deno.args[0] ?? "http://localhost:8787";
const root = artefactsDir();
const endpoint = (key: string): string =>
  `${base}/cdn-cgi/local/explorer/api/r2/buckets/${BUCKET}/objects/` +
  encodeURIComponent(`${PREFIX}${key}`);

/** Every file under `dir`, as paths relative to `root`. */
const walk = async (dir: string, rel = ""): Promise<string[]> => {
  const out: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    const path = rel === "" ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory) {
      out.push(...await walk(`${dir}/${entry.name}`, path));
    } else if (entry.isFile) out.push(path);
  }
  return out;
};

const upload = async (key: string): Promise<void> => {
  const response = await fetch(endpoint(key), {
    method: "PUT",
    body: await Deno.readFile(`${root}/${key}`),
  });
  if (!response.ok) {
    throw new Error(`${key}: ${response.status} ${await response.text()}`);
  }
  await response.body?.cancel();
};

const keys = await walk(root);
const t0 = performance.now();
let next = 0;
await Promise.all(
  Array.from({ length: CONCURRENCY }, async () => {
    while (next < keys.length) await upload(keys[next++]);
  }),
);
console.log(
  `Seeded ${keys.length} objects from ${root} into ${BUCKET}/${PREFIX} ` +
    `in ${Math.round(performance.now() - t0)}ms`,
);
