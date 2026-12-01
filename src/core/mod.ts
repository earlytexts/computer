/**
 * The core's front door, with two ways in:
 *
 *   - `serveCore(blobs)` (or `serveComputer`) — the serve path. It binds the
 *     in-process `Computer`, and the pre-rendered reading pages, over artefacts
 *     read through a Blobs port, trusting the build it is pointed at and never
 *     rebuilding. Every table is read lazily, on first use. This is all a
 *     Worker runs (over R2).
 *   - `openComputer(io, paths)` — the local path. It rebuilds the artefacts
 *     first if they are stale or missing, then serves them from disk through
 *     the same `serveComputer`.
 *
 * The artefact format is an internal optimisation behind this seam; nothing
 * above the core sees `ServeArtefacts`, the codec, or the stores.
 *
 * This module imports no filesystem code (the local entry points pass `denoIo`
 * from io.ts; tests pass an in-memory equivalent), so the Worker bundle can
 * import it without node compat.
 */

import { type Manifest, PIPELINE_VERSION } from "./artefacts.ts";
import type { Blobs } from "./blobs.ts";
import { buildArtefactsToDisk, ensureArtefacts } from "./pipeline.ts";
import { loadTables, type TableOptions } from "./serve/tables.ts";
import { localComputer } from "./serve/localComputer.ts";
import { createPages, type Pages } from "./serve/pages.ts";
import type { Io } from "./io.ts";
import type { Computer } from "../types.ts";

export { buildArtefactsToDisk, PIPELINE_VERSION };
export type { Blobs, Computer, Io, Manifest, Pages, TableOptions };

/**
 * A `Computer` over the artefacts behind `blobs`, with the pre-rendered reading
 * pages it answers from (which the HTTP server sends as they are). Reads
 * nothing until asked; see tables.ts for `wholeIndex`, which a deployment too
 * small to hold the whole postings index turns off.
 */
export const serveCore = (
  blobs: Blobs,
  options: TableOptions = {},
): { computer: Computer; pages: Pages } => {
  const pages = createPages(blobs);
  return {
    computer: localComputer(loadTables(blobs, options), blobs, pages),
    pages,
  };
};

/** As `serveCore`, the `Computer` alone. */
export const serveComputer = (
  blobs: Blobs,
  options: TableOptions = {},
): Computer => serveCore(blobs, options).computer;

/**
 * Open a `Computer` over a local corpus: rebuild its artefacts first if stale
 * or missing, then serve them. Returns the build manifest too (for the caller
 * to report stats/warnings). `log` receives the freshness/rebuild line; callers
 * point it at stdout (HTTP) or stderr (stdio), or omit it.
 */
export const openComputer = async (
  io: Io,
  paths: { corpusDir: string; artefactsDir: string },
  log: (message: string) => void = () => {},
): Promise<{ computer: Computer; pages: Pages; manifest: Manifest }> => {
  const manifest = await ensureArtefacts(
    io,
    paths.corpusDir,
    paths.artefactsDir,
    log,
  );
  return { ...serveCore(io.blobs(paths.artefactsDir)), manifest };
};
