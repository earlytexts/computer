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
} from "./store.ts";
import { createCountStore } from "./counts.ts";
import { type Page, pageJson, type Pages } from "./pages.ts";
import { once } from "./memo.ts";
import type { Tables } from "./tables.ts";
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
  const tokens = once(async () => {
    const { units, overlay } = await tables.analysis();
    return createTokenStore(units, overlay, blobs);
  });
  const similarStore = createSimilarStore(blobs);
  const topics = createTopicsStore(blobs);
  const counts = createCountStore(blobs, tables.manifest);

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
      const found = await pages.work(author, work);
      // compareResponse resolves the two edition slugs itself.
      return found === undefined
        ? undefined
        : compareResponse(found.authors, found.work, lower(a), lower(b));
    },
    compareSection: async (author, work, a, b, path, version) => {
      const found = await pages.work(author, work);
      return found === undefined ? undefined : compareSectionResponse(
        found,
        found.authors,
        found.work,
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
      concordanceResponse(
        await store(),
        await tokens(),
        await tables.analysis(),
        params,
      ),
    keywords: async (params) =>
      keywordsResponse(await tables.manifest(), counts, params),
    collocations: async (params) =>
      collocationsResponse(
        await tokens(),
        await tables.analysis(),
        counts,
        params,
      ),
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
