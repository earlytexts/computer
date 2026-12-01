/**
 * An in-process implementation of the `Computer` interface, backed by the API
 * builders in api.ts instead of HTTP. It lets the tools in tools.ts run inside
 * the computer (for the MCP server) with no network hop: the same builders the
 * REST routes serve, the same slug→entry resolution server.ts does, returning
 * the typed responses (or undefined for not-found) the interface promises.
 *
 * Nothing is read up front. Each method awaits only the tables it needs (see
 * tables.ts), and the stores over them are built on first use, so a reading
 * request never pays for the vocabulary or the postings.
 */

import type { CatalogueArtefact, WorkEntry } from "../artefacts.ts";
import type { Blobs } from "../blobs.ts";
import {
  createBlockStore,
  createSimilarStore,
  createTokenStore,
  createTopicsStore,
  findAuthorEntry,
  findEditionEntry,
} from "./store.ts";
import { once, type Tables } from "./tables.ts";
import {
  catalogueResponse,
  collocationsResponse,
  compareResponse,
  compareSectionResponse,
  concordanceResponse,
  editionResponse,
  frequencyResponse,
  fullTextResponse,
  keywordsResponse,
  searchResponse,
  sectionFullTextResponse,
  sectionResponse,
  similarResponse,
  topicMixResponse,
  topicsResponse,
} from "./api.ts";
import type { Computer } from "../../types.ts";

const lower = (slug: string): string => slug.toLowerCase();
const lowerPath = (path: string[]): string[] => path.map(lower);

export const localComputer = (tables: Tables, blobs: Blobs): Computer => {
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

  // As above, plus an edition entry, defaulting to the work's canonical edition
  // when none is named — the same default the HTTP routes apply.
  const resolve = async (author: string, work: string, edition?: string) => {
    const pair = await authorWork(author, work);
    if (pair === undefined) return undefined;
    const editionEntry = findEditionEntry(
      pair.work,
      lower(edition ?? pair.work.meta.canonicalSlug),
    );
    return editionEntry === undefined
      ? undefined
      : { ...pair, edition: editionEntry };
  };

  return {
    catalogue: async () => catalogueResponse(await tables.catalogue()),
    edition: async (author, work, edition, version) => {
      const found = await resolve(author, work, edition);
      return found === undefined ? undefined : editionResponse(
        await store(),
        found.authors,
        found.work,
        found.edition,
        version,
      );
    },
    fullText: async (author, work, edition, version) => {
      const found = await resolve(author, work, edition);
      return found === undefined ? undefined : fullTextResponse(
        await store(),
        found.authors,
        found.work,
        found.edition,
        version,
      );
    },
    section: async (author, work, edition, path, version) => {
      const found = await resolve(author, work, edition);
      return found === undefined ? undefined : sectionResponse(
        await store(),
        found.authors,
        found.work,
        found.edition,
        lowerPath(path),
        version,
      );
    },
    sectionFullText: async (author, work, edition, path, version) => {
      const found = await resolve(author, work, edition);
      return found === undefined ? undefined : sectionFullTextResponse(
        await store(),
        found.authors,
        found.work,
        found.edition,
        lowerPath(path),
        version,
      );
    },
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

/**
 * Every work keyed by its host path `<hostSlug>/<workSlug>` — a single author's
 * slug, or a joint slug ("astell-norris") for a co-authored work. This is the
 * one URL a work lives at; the co-authored work is reached only by its joint
 * host, not under either author.
 */
const indexHosts = (catalogue: CatalogueArtefact): Map<string, WorkEntry> => {
  const byHost = new Map<string, WorkEntry>();
  for (const a of catalogue.authors) {
    for (const w of a.works) byHost.set(`${w.meta.hostSlug}/${w.meta.slug}`, w);
  }
  return byHost;
};
