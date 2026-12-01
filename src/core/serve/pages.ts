/**
 * Serve the pre-rendered reading pages (see ../pages.ts). A request reads the
 * route index (once per instance), its edition's pack index (kept under a small
 * LRU), then its page by byte range. The HTTP server sends those gzipped bytes
 * as they are; `Computer` methods parse them (`pageJson`).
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
} from "../pages.ts";
import { once } from "./tables.ts";
import type { Version } from "../../types.ts";

/** A stored response: gzipped JSON, or plain JSON when it was relabelled. */
export type Page = { bytes: Uint8Array; gzip: boolean };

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
};

export const createPages = (blobs: Blobs, maxPacks = 32): Pages => {
  const routes = once(async (): Promise<PageRoutes> =>
    parseRoutes(required(PAGES_JSON, await blobs.getText(PAGES_JSON)))
  );
  const catalogue = once(async (): Promise<Page> => ({
    bytes: required(CATALOGUE_PAGE, await blobs.get(CATALOGUE_PAGE)),
    gzip: true,
  }));
  const packs = new Map<string, Promise<PackIndex>>();
  const packIndex = (key: string, length: number): Promise<PackIndex> => {
    const cached = packs.get(key);
    if (cached !== undefined) {
      packs.delete(key); // reinsert as most-recently-used
      packs.set(key, cached);
      return cached;
    }
    const loading = blobs.getRange(key, 0, length).then((bytes) =>
      JSON.parse(decoder.decode(required(key, bytes))) as PackIndex
    );
    // A failed read is not kept, so the next request retries it.
    loading.catch(() => packs.delete(key));
    packs.set(key, loading);
    while (packs.size > maxPacks) packs.delete(packs.keys().next().value!);
    return loading;
  };

  return {
    catalogue,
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
