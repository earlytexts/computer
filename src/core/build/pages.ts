/**
 * Pre-render the reading pages, and the compare routes' per-work entries (see
 * pages.ts for the format). Runs after the
 * artefacts are serialized, over those very files, through the serve side's
 * own tables, block store and response builders — so a stored page is exactly
 * what the live route would have answered, and there is one implementation of
 * each response.
 */

import {
  type ArtefactFiles,
  editionDir,
  PIPELINE_VERSION,
  type ReadingTables,
} from "../artefacts.ts";
import { memoryBlobs } from "../blobs.ts";
import {
  CATALOGUE_PAGE,
  gzip,
  packKey,
  pageKey,
  type PageRoute,
  type PageRoutes,
  PAGES_JSON,
  withVersion,
  type WorkPage,
  WORKS_PAGE,
} from "../pages.ts";
import {
  catalogueResponse,
  editionResponse,
  fullTextResponse,
  sectionFullTextResponse,
  sectionResponse,
} from "../serve/api.ts";
import {
  type BlockStore,
  createBlockStore,
  findAuthorEntry,
  indexHosts,
} from "../serve/store.ts";
import { loadTables } from "../serve/tables.ts";
import type { EditionEntry, SkeletonSection, WorkEntry } from "../artefacts.ts";
import type { AuthorMeta, Version } from "../../types.ts";

const encoder = new TextEncoder();

/** Render every reading page into `files`: the packs, the catalogue, the index. */
export const buildPages = async (files: ArtefactFiles): Promise<void> => {
  const blobs = memoryBlobs(() => files);
  const tables = loadTables(blobs);
  const catalogue = await tables.catalogue();
  const reading = await tables.reading();
  const store = createBlockStore(reading, blobs);

  files.set(
    CATALOGUE_PAGE,
    await gzip(encoder.encode(JSON.stringify(catalogueResponse(catalogue)))),
  );
  const routes: PageRoutes = { pipelineVersion: PIPELINE_VERSION, works: {} };
  const entries: Uint8Array[] = [];
  let at = 0;
  for (const [hostWork, work] of indexHosts(catalogue)) {
    const authors = work.meta.authorSlugs.map(
      (slug) => findAuthorEntry(catalogue, slug)!.meta,
    );
    const editions: Record<string, number> = {};
    for (const edition of work.editions) {
      const pages = await renderEdition(store, authors, work, edition);
      const { bytes, indexLength } = pack(pages);
      files.set(packKey(hostWork, edition.meta.slug), bytes);
      editions[edition.meta.slug] = indexLength;
    }
    const entry = encode(JSON.stringify(workPage(reading, authors, work)));
    entries.push(entry);
    routes.works[hostWork] = {
      canonical: work.meta.canonicalSlug,
      editions,
      entry: [at, entry.length],
    };
    at += entry.length;
  }
  files.set(WORKS_PAGE, concat(entries, at));
  files.set(PAGES_JSON, encoder.encode(JSON.stringify(routes)));
};

const OTHER_VERSIONS: Version[] = ["original", "both"];

/**
 * One edition's pages, keyed by page key: the edition and its full text, then
 * each section and its full text, in the edited version and in each other
 * version that the edited one cannot be relabelled into.
 */
const renderEdition = async (
  store: BlockStore,
  authors: AuthorMeta[],
  work: WorkEntry,
  edition: EditionEntry,
): Promise<Map<string, Uint8Array>> => {
  const pages = new Map<string, Uint8Array>();
  const add = async (
    route: PageRoute,
    path: string[],
    render: (version: Version) => Promise<unknown>,
  ) => {
    const edited = JSON.stringify(await render("edited"));
    pages.set(pageKey(route, path, "edited"), await gzip(encode(edited)));
    for (const version of OTHER_VERSIONS) {
      const json = JSON.stringify(await render(version));
      if (withVersion(edited, version) !== json) {
        pages.set(pageKey(route, path, version), await gzip(encode(json)));
      }
    }
  };
  await add(
    "edition",
    [],
    (v) => editionResponse(store, authors, work, edition, v),
  );
  await add(
    "fullText",
    [],
    (v) => fullTextResponse(store, authors, work, edition, v),
  );
  for (const section of everySection(edition.sections)) {
    await add(
      "section",
      section.path,
      (v) => sectionResponse(store, authors, work, edition, section, v),
    );
    await add(
      "sectionFullText",
      section.path,
      (v) => sectionFullTextResponse(store, authors, work, edition, section, v),
    );
  }
  return pages;
};

const encode = (text: string): Uint8Array => encoder.encode(text);

/**
 * A work's compare entry: its authors and catalogue entry, and the location of
 * every block its editions' skeletons name (their own, or borrowed from
 * another edition's file).
 */
const workPage = (
  reading: ReadingTables,
  authors: AuthorMeta[],
  work: WorkEntry,
): WorkPage => {
  const { manifest, units } = reading;
  const files: string[] = [];
  const fileIndex = new Map<string, number>();
  const located: WorkPage["units"] = {};
  const locate = (unit: number) => {
    const file = `${editionDir(manifest.editions[units.edition[unit]])}` +
      "/blocks.jsonl";
    let f = fileIndex.get(file);
    if (f === undefined) {
      f = files.length;
      fileIndex.set(file, f);
      files.push(file);
    }
    located[unit] = [f, units.byteOffset[unit], units.byteLength[unit]];
  };
  const walk = (sections: SkeletonSection[]) => {
    for (const section of sections) {
      section.units.forEach(locate);
      walk(section.children);
    }
  };
  for (const edition of work.editions) {
    edition.units.forEach(locate);
    walk(edition.sections);
  }
  return { authors, work, files, units: located };
};

const concat = (parts: Uint8Array[], length: number): Uint8Array => {
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

/** Every section, depth-first. */
const everySection = (sections: SkeletonSection[]): SkeletonSection[] =>
  sections.flatMap((s) => [s, ...everySection(s.children)]);

/** A pack: its index (page key → [offset, length] after it), then the pages. */
const pack = (
  pages: Map<string, Uint8Array>,
): { bytes: Uint8Array; indexLength: number } => {
  const index: Record<string, [number, number]> = {};
  let at = 0;
  for (const [key, page] of pages) {
    index[key] = [at, page.length];
    at += page.length;
  }
  const head = encoder.encode(JSON.stringify(index));
  const bytes = new Uint8Array(head.length + at);
  bytes.set(head, 0);
  let offset = head.length;
  for (const page of pages.values()) {
    bytes.set(page, offset);
    offset += page.length;
  }
  return { bytes, indexLength: head.length };
};
