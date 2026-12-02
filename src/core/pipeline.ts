/**
 * The two phase transitions the local entry points drive, factored out so they
 * share one implementation instead of each pasting the steps:
 *
 *   BUILD   corpus ──► artefacts/ on disk        (buildArtefactsToDisk)
 *   ENSURE  rebuild the artefacts first if they are stale or missing, and
 *           report the manifest the server will run from (ensureArtefacts)
 *
 * Both take an Io adapter: all filesystem effects go through it, and the steps
 * between (loadCatalogue, buildArtefacts, the codec, isFresh) are pure. build.ts
 * is the CLI for the build; main.ts and stdio.ts ensure, then serve. Serving
 * itself (serveComputer) never builds: a Worker cannot, so the freshness logic
 * lives here only, on the local path.
 */

import {
  ARTEFACT_FILES,
  type Artefacts,
  type CorpusScan,
  isFresh,
  type Manifest,
  serializeArtefacts,
} from "./artefacts.ts";
import { buildArtefacts } from "./build/builder.ts";
import { buildPages } from "./build/pages.ts";
import { loadCatalogue } from "./build/catalogue.ts";
import type { Io } from "./io.ts";

/**
 * Compile the corpus and write every derived artefact to `artefactsDir`
 * (the pre-rendered reading pages included, rendered from the others),
 * returning the built artefacts (for the caller to report stats/warnings).
 * Pass `scan` to reuse a fingerprint already taken; otherwise it is computed.
 */
export const buildArtefactsToDisk = async (
  io: Io,
  corpusDir: string,
  artefactsDir: string,
  scan?: CorpusScan,
): Promise<Artefacts> => {
  const { catalogue, warnings } = await loadCatalogue(io, corpusDir);
  const corpusScan = scan ?? await io.scanCorpus(corpusDir);
  const artefacts = buildArtefacts(catalogue, warnings, corpusScan);
  const files = serializeArtefacts(artefacts);
  await buildPages(files);
  await io.writeArtefacts(artefactsDir, files);
  return artefacts;
};

/**
 * Make sure the artefacts in `artefactsDir` are fresh for the corpus, rebuilding
 * them first if they are stale or missing (so a `deno task build` is an
 * optimisation, not a requirement), and return their manifest. `log` receives
 * the freshness/rebuild line (openComputer passes its caller's, or a no-op).
 */
export const ensureArtefacts = async (
  io: Io,
  corpusDir: string,
  artefactsDir: string,
  log: (message: string) => void,
): Promise<Manifest> => {
  const scan = await io.scanCorpus(corpusDir);
  const existing = await readManifest(io, artefactsDir);
  if (existing !== null && isFresh(existing, scan)) {
    log(`Artefacts: ${artefactsDir} (fresh)`);
    return existing;
  }
  log(`Artefacts: ${artefactsDir} (stale or missing; rebuilding)`);
  return (await buildArtefactsToDisk(io, corpusDir, artefactsDir, scan))
    .manifest;
};

/** The artefacts' manifest, or null when absent (the freshness probe). */
const readManifest = async (
  io: Io,
  artefactsDir: string,
): Promise<Manifest | null> => {
  const text = await io.blobs(artefactsDir).getText(ARTEFACT_FILES.manifest);
  return text === null ? null : JSON.parse(text) as Manifest;
};
