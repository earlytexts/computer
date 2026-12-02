/**
 * Serve the pre-rendered reading pages (see ../pages.ts). A request reads the
 * route index (once per instance), its edition's pack index (kept under a small
 * LRU), then its page by byte range. The HTTP server sends those gzipped bytes
 * as they are; `Computer` methods parse them (`pageJson`). The compare routes,
 * which diff live, read their work's entry (also under a small LRU) and then
 * just the blocks they compare, by range.
 */

import { type Blobs, required } from "../blobs.ts";
import {
  CATALOGUE_PAGE,
  gunzip,
  type PackIndex,
  packKey,
  pageKey,
  type PageRoute,
  type PageRoutes,
  PAGES_JSON,
  parseRoutes,
  withVersion,
  type WorkPage,
  WORKS_PAGE,
} from "../pages.ts";
import type { WorkEntry } from "../artefacts.ts";
import type { Block } from "@earlytexts/markit";
import { once } from "./tables.ts";
import type { AuthorMeta, Version } from "../../types.ts";

/** A stored response: gzipped JSON, or plain JSON when it was relabelled. */
export type Page = { bytes: Uint8Array; gzip: boolean };

/** A work, for the compare routes: its entry and a reader for its blocks. */
export type WorkReader = {
  authors: AuthorMeta[];
  work: WorkEntry;
  /** The compiled blocks at these unit indices, in order, read by range. */
  blocks: (units: number[]) => Promise<Block[]>;
};

export type Pages = {
  /** The catalogue response. */
  catalogue: () => Promise<Page>;
  /**
   * A reading route's response, or undefined when the work, edition or section
   * does not exist. Slugs are matched lowercased; the edition defaults to the
   * work's canonical one.
   */
  read: (
    route: PageRoute,
    host: string,
    work: string,
    edition: string | undefined,
    path: string[],
    version: Version,
  ) => Promise<Page | undefined>;
  /** A work by its host path, for the compare routes; undefined if unknown. */
  work: (host: string, work: string) => Promise<WorkReader | undefined>;
};

export const createPages = (
  blobs: Blobs,
  maxPacks = 32,
  maxWorks = 8,
): Pages => {
  const routes = once(async (): Promise<PageRoutes> =>
    parseRoutes(required(PAGES_JSON, await blobs.getText(PAGES_JSON)))
  );
  const catalogue = once(async (): Promise<Page> => ({
    bytes: required(CATALOGUE_PAGE, await blobs.get(CATALOGUE_PAGE)),
    gzip: true,
  }));
  const packs = lru<PackIndex>(maxPacks);
  const packIndex = (key: string, length: number): Promise<PackIndex> =>
    packs(key, async () =>
      JSON.parse(
        decoder.decode(required(key, await blobs.getRange(key, 0, length))),
      ) as PackIndex);
  const works = lru<WorkReader>(maxWorks);
  const workReader = (
    key: string,
    [offset, length]: [number, number],
  ): Promise<WorkReader> =>
    works(key, async () => {
      const bytes = required(
        WORKS_PAGE,
        await blobs.getRange(WORKS_PAGE, offset, length),
      );
      const page = JSON.parse(decoder.decode(bytes)) as WorkPage;
      return {
        authors: page.authors,
        work: page.work,
        blocks: (units) => readBlocks(blobs, page, units),
      };
    });

  return {
    catalogue,
    work: async (host, work) => {
      const hostWork = `${lower(host)}/${lower(work)}`;
      const entry = own((await routes()).works, hostWork);
      return entry === undefined
        ? undefined
        : await workReader(hostWork, entry.entry);
    },
    read: async (route, host, work, edition, path, version) => {
      const hostWork = `${lower(host)}/${lower(work)}`;
      const entry = own((await routes()).works, hostWork);
      if (entry === undefined) return undefined;
      const slug = lower(edition ?? entry.canonical);
      const indexLength = own(entry.editions, slug);
      if (indexLength === undefined) return undefined;
      const key = packKey(hostWork, slug);
      const index = await packIndex(key, indexLength);
      const page = (at: [number, number]) =>
        blobs.getRange(key, indexLength + at[0], at[1])
          .then((bytes) => required(key, bytes));
      const lowered = path.map(lower);

      const stored = own(index, pageKey(route, lowered, version));
      if (stored !== undefined) {
        return { bytes: await page(stored), gzip: true };
      }
      // Not stored: the edited page relabelled, or no such page at all.
      const edited = own(index, pageKey(route, lowered, "edited"));
      if (edited === undefined) return undefined;
      const json = decoder.decode(await gunzip(await page(edited)));
      return { bytes: encoder.encode(withVersion(json, version)), gzip: false };
    },
  };
};

/**
 * A memoised loader under a small LRU: the first call for a key starts the
 * load and later calls share it, most recently used kept. A failed load is
 * dropped, so the next request retries it.
 */
const lru = <T>(max: number) => {
  const cache = new Map<string, Promise<T>>();
  return (key: string, load: () => Promise<T>): Promise<T> => {
    const cached = cache.get(key);
    if (cached !== undefined) {
      cache.delete(key); // reinsert as most-recently-used
      cache.set(key, cached);
      return cached;
    }
    const loading = load();
    loading.catch(() => cache.delete(key));
    cache.set(key, loading);
    while (cache.size > max) cache.delete(cache.keys().next().value!);
    return loading;
  };
};

/**
 * Blocks by unit, read by byte range from their blocks.jsonl files. Runs of
 * units that sit back to back in one file (a section's own blocks always do)
 * are read as one range and sliced.
 */
const readBlocks = async (
  blobs: Blobs,
  page: WorkPage,
  units: number[],
): Promise<Block[]> => {
  const runs: { file: number; start: number; end: number; units: number[] }[] =
    [];
  for (const unit of units) {
    const [file, offset, length] = page.units[unit];
    const last = runs[runs.length - 1];
    // Blocks are newline-separated, so the next one starts a byte later.
    if (
      last?.file === file && (offset === last.end || offset === last.end + 1)
    ) {
      last.end = offset + length;
      last.units.push(unit);
    } else {runs.push({
        file,
        start: offset,
        end: offset + length,
        units: [unit],
      });}
  }
  const read = await Promise.all(runs.map(async (run) => {
    const key = page.files[run.file];
    const bytes = required(
      key,
      await blobs.getRange(key, run.start, run.end - run.start),
    );
    return run.units.map((unit) => {
      const [, offset, length] = page.units[unit];
      const at = offset - run.start;
      return JSON.parse(
        decoder.decode(bytes.subarray(at, at + length)),
      ) as Block;
    });
  }));
  return read.flat();
};

/** A page's response, parsed. */
export const pageJson = async <T>(page: Page): Promise<T> =>
  JSON.parse(
    decoder.decode(page.gzip ? await gunzip(page.bytes) : page.bytes),
  ) as T;

const decoder = new TextDecoder();
const encoder = new TextEncoder();

const lower = (slug: string): string => slug.toLowerCase();

/** A record's own value for `key` (never one inherited from Object). */
const own = <T>(record: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;
