/**
 * An in-process implementation of the `Computer` interface, backed by the API
 * builders in api.ts instead of HTTP. It lets the tools in tools.ts run inside
 * the computer (for the MCP server) with no network hop: the same builders the
 * REST routes serve, the same slug→entry resolution server.ts does, returning
 * the typed responses (or undefined for not-found) the interface promises.
 *
 * Nothing is read up front. The reading routes and the catalogue answer from
 * the pre-rendered pages (pages.ts), parsing the stored bytes; every other
 * method awaits only the tables it needs (see tables.ts), and the stores over
 * them are built on first use.
 */

import type { Blobs } from "../blobs.ts";
import {
  createBlockStore,
  createSimilarStore,
  createTokenStore,
  createTopicsStore,
  findAuthorEntry,
  indexHosts,
} from "./store.ts";
import { type Page, pageJson, type Pages } from "./pages.ts";
import { once, type Tables } from "./tables.ts";
import {
  collocationsResponse,
  compareResponse,
  compareSectionResponse,
  concordanceResponse,
  frequencyResponse,
  keywordsResponse,
  searchResponse,
  similarResponse,
  topicMixResponse,
  topicsResponse,
} from "./api.ts";
import type { Computer } from "../../types.ts";

const lower = (slug: string): string => slug.toLowerCase();

const lowerPath = (path: string[]): string[] => path.map(lower);

export const localComputer = (
  tables: Tables,
  blobs: Blobs,
  pages: Pages,
): Computer => {
  const store = once(async () =>
    createBlockStore(await tables.reading(), blobs)
  );
  const tokens = once(async () =>
    createTokenStore(await tables.reading(), blobs)
  );
  const similarStore = createSimilarStore(blobs);
  const topics = createTopicsStore(blobs);
  const hosts = once(async () => indexHosts(await tables.catalogue()));

  // Resolve a work by its host path, and the full list of its authors (so every
  // response carries them). Slugs are lowercased to match the HTTP routes
  // (server.ts lowercases every path segment).
  const authorWork = async (host: string, work: string) => {
    const [catalogue, byHost] = await Promise.all([
      tables.catalogue(),
      hosts(),
    ]);
    const workEntry = byHost.get(`${lower(host)}/${lower(work)}`);
    if (workEntry === undefined) return undefined;
    // The work's authors, mapped to their metadata for the response; every slug
    // names a catalogue author (the build registered the work under each).
    const authors = workEntry.meta.authorSlugs.map(
      (slug) => findAuthorEntry(catalogue, slug)!.meta,
    );
    return { authors, work: workEntry };
  };

  return {
    catalogue: async () => pageJson(await pages.catalogue()),
    edition: (author, work, edition, version = "edited") =>
      page(pages.read("edition", author, work, edition, [], version)),
    fullText: (author, work, edition, version = "edited") =>
      page(pages.read("fullText", author, work, edition, [], version)),
    section: (author, work, edition, path, version = "edited") =>
      page(pages.read("section", author, work, edition, path, version)),
    sectionFullText: (author, work, edition, path, version = "edited") =>
      page(pages.read("sectionFullText", author, work, edition, path, version)),
    compare: async (author, work, a, b) => {
      const pair = await authorWork(author, work);
      // compareResponse resolves the two edition slugs itself.
      return pair === undefined
        ? undefined
        : compareResponse(pair.authors, pair.work, lower(a), lower(b));
    },
    compareSection: async (author, work, a, b, path, version) => {
      const pair = await authorWork(author, work);
      return pair === undefined ? undefined : compareSectionResponse(
        await store(),
        pair.authors,
        pair.work,
        lower(a),
        lower(b),
        lowerPath(path),
        version,
      );
    },
    search: async (params) =>
      searchResponse(await store(), await tables.analysis(), params),
    frequency: async (params) =>
      frequencyResponse(await tables.analysis(), params),
    concordance: async (params) =>
      concordanceResponse(await store(), await tables.analysis(), params),
    keywords: async (params) =>
      keywordsResponse(await tables.analysis(), params),
    collocations: async (params) =>
      collocationsResponse(await tokens(), await tables.analysis(), params),
    similar: async (params) =>
      similarResponse(similarStore, await tables.manifest(), params),
    topics: async (params) =>
      topicsResponse(topics, await tables.manifest(), params),
    topicMix: async (params) =>
      topicMixResponse(topics, await tables.manifest(), params),
  };
};

/** A stored page, parsed; undefined when there is none. */
const page = async <T>(
  read: Promise<Page | undefined>,
): Promise<T | undefined> => {
  const found = await read;
  return found === undefined ? undefined : pageJson<T>(found);
};
