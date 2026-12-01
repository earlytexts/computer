/**
 * The imperative shell: the one module that touches the filesystem. Everything
 * below it is either pure (buildArtefacts, the codec in artefacts.ts, isFresh)
 * or reaches the disk only through a port — a CatalogueReader for the corpus's
 * compiled output, and the read-only Blobs (blobs.ts) the serve side reads the
 * artefacts through. The local entry points construct `denoIo` and pass it to
 * the pipeline; tests pass an in-memory equivalent; the Worker never imports
 * this module (it reads R2 instead).
 *
 * The corpus is consumed as the compiled `catalogue/` the corpus build produces
 * (catalogue.json + per-edition documents), never by scanning `.mit` directly.
 *
 * Invariant: this is the only file in src/ that touches the filesystem. The
 * build side uses Deno's APIs; the serve side's reader (fsBlobs) uses
 * `node:fs/promises`, so it runs unchanged on Deno, Bun, or Node.
 */

import { open, readFile } from "node:fs/promises";
import type {
  CatalogueFile,
  CatalogueReader,
  RawDoc,
} from "./build/catalogue.ts";
import type { Dictionary } from "@earlytexts/corpus/wire";
import type { Blobs } from "./blobs.ts";
import {
  ARTEFACT_FILES,
  type ArtefactFiles,
  type CorpusScan,
} from "./artefacts.ts";

/**
 * The capabilities the local pipeline needs: read the compiled corpus,
 * fingerprint it, write the artefacts, and read them back (as Blobs, the same
 * port the Worker serves R2 through).
 */
export interface Io extends CatalogueReader {
  /** Fingerprint the compiled catalogue (its size and content hash). */
  scanCorpus(corpusDir: string): Promise<CorpusScan>;
  /** Write serialized artefacts to `dir`, replacing what was there. */
  writeArtefacts(dir: string, files: ArtefactFiles): Promise<void>;
  /** Read-only access to the artefacts under `dir`. */
  blobs(dir: string): Blobs;
}

const readJson = async <T>(path: string): Promise<T | null> => {
  try {
    return JSON.parse(await Deno.readTextFile(path)) as T;
  } catch {
    return null;
  }
};

/** A cheap djb2 content hash, stable across copies of identical content. */
const hash = (text: string): number => {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = (h * 33 + text.charCodeAt(i)) | 0;
  return h;
};

/**
 * Fingerprint the compiled catalogue by the *content* of its `catalogue.json`
 * and `dictionary.json` (the corpus build rewrites the whole `catalogue/` each
 * run, so these change whenever anything in the corpus — text or register —
 * does). We hash the content rather than stat mtime because mtime is not
 * preserved across a deploy snapshot (e.g. Deno Deploy), which would make
 * freshly-built artefacts look stale at boot and trigger a rebuild on a
 * read-only filesystem. Absent when the corpus was never built. The dictionary
 * is folded in so a register-only edit (which need not touch catalogue.json)
 * still invalidates the derived artefacts.
 */
const scanCorpus = async (corpusDir: string): Promise<CorpusScan> => {
  try {
    const catalogue = await Deno.readTextFile(
      `${corpusDir}/catalogue/catalogue.json`,
    );
    const dictionary = await Deno.readTextFile(
      `${corpusDir}/catalogue/dictionary.json`,
    ).catch(() => ""); // absent for a corpus compiled before the dictionary
    return {
      files: catalogue.length + dictionary.length,
      modified: hash(`${catalogue}\0${dictionary}`),
    };
  } catch {
    return { files: 0, modified: 0 };
  }
};

/**
 * Write the serialized artefacts to `dir`, replacing what was there. Refuses to
 * clear a directory that doesn't look like an artefacts directory. The manifest
 * is written last, so a directory with a manifest is a complete build.
 */
const writeArtefacts = async (
  dir: string,
  files: ArtefactFiles,
): Promise<void> => {
  let existing: string[] = [];
  try {
    for await (const entry of Deno.readDir(dir)) existing.push(entry.name);
  } catch {
    existing = [];
  }
  if (existing.length > 0) {
    if (!existing.includes(ARTEFACT_FILES.manifest)) {
      throw new Error(
        `${dir} is not empty and has no ${ARTEFACT_FILES.manifest}; ` +
          `refusing to replace it`,
      );
    }
    await Deno.remove(dir, { recursive: true });
  }
  await Deno.mkdir(dir, { recursive: true });
  for (const [rel, bytes] of files) {
    if (rel === ARTEFACT_FILES.manifest) continue;
    const path = `${dir}/${rel}`;
    await Deno.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true });
    await Deno.writeFile(path, bytes);
  }
  const manifest = files.get(ARTEFACT_FILES.manifest);
  if (manifest !== undefined) {
    await Deno.writeFile(`${dir}/${ARTEFACT_FILES.manifest}`, manifest);
  }
};

/**
 * Blobs over an artefacts directory, through `node:fs/promises`. A missing file
 * reads as null; a range is read with one positioned read (looping only if the
 * OS returns it short) and comes back short when the file ends sooner.
 */
export const fsBlobs = (dir: string): Blobs => {
  const get = async (key: string): Promise<Uint8Array | null> => {
    try {
      return new Uint8Array(await readFile(`${dir}/${key}`));
    } catch {
      return null;
    }
  };
  return {
    get,
    getText: async (key) => {
      try {
        return await readFile(`${dir}/${key}`, "utf8");
      } catch {
        return null;
      }
    },
    getRange: async (key, offset, length) => {
      let file;
      try {
        file = await open(`${dir}/${key}`, "r");
      } catch {
        return null;
      }
      try {
        const buffer = new Uint8Array(length);
        let read = 0;
        while (read < length) {
          const { bytesRead } = await file.read(
            buffer,
            read,
            length - read,
            offset + read,
          );
          if (bytesRead === 0) break;
          read += bytesRead;
        }
        return read === length ? buffer : buffer.slice(0, read);
      } finally {
        await file.close();
      }
    },
  };
};

/** The production io adapter, backed by Deno's filesystem. */
export const denoIo: Io = {
  readCatalogue: (corpusDir) =>
    readJson<CatalogueFile>(`${corpusDir}/catalogue/catalogue.json`),
  readDocument: (corpusDir, docKey) =>
    readJson<RawDoc>(`${corpusDir}/catalogue/documents/${docKey}.json`),
  readDictionary: (corpusDir) =>
    readJson<Dictionary>(`${corpusDir}/catalogue/dictionary.json`),
  scanCorpus,
  writeArtefacts,
  blobs: fsBlobs,
};
