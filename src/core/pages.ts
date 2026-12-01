/**
 * The pre-rendered reading pages: the format the build writes (build/pages.ts)
 * and the serve side reads (serve/pages.ts). Every reading response (an
 * edition, its full text, each section, each section's full text, in each
 * version) and the catalogue response is rendered at build time by the same
 * builders that would answer it live, gzipped, and stored, so a request costs a
 * lookup and a byte-range read: no tables to load, no JSON to parse or write.
 *
 *   pages.json                       the route index: the pipeline version and,
 *                                    per work (`host/work`), its canonical
 *                                    edition slug and each edition's pack
 *                                    index length
 *   pages/catalogue.json.gz          the catalogue response
 *   pages/<host>/<work>/<edition>.bin
 *                                    one pack per edition: its index (JSON,
 *                                    page key → [offset, length] after the
 *                                    index), then the gzipped responses
 *
 * A version whose response differs from the edited one only in its `version`
 * field (an edition with no editorial markup, which is most of them) is not
 * stored: the reader takes the edited response and rewrites that one field
 * (`withVersion`). The build stores a version only when that rewrite would not
 * reproduce it exactly, so the rule is checked, not assumed.
 *
 * Pure of any runtime but the web-standard compression streams, which Deno and
 * Workers both provide.
 */

import { PIPELINE_VERSION } from "./artefacts.ts";
import type { Version } from "../types.ts";

/** The reading routes served from pages. */
export type PageRoute = "edition" | "fullText" | "section" | "sectionFullText";

export const PAGES_JSON = "pages.json";
export const CATALOGUE_PAGE = "pages/catalogue.json.gz";

/** The route index (pages.json). */
export type PageRoutes = {
  pipelineVersion: string;
  /** `host/work` → its canonical slug and edition slug → pack index length. */
  works: Record<
    string,
    { canonical: string; editions: Record<string, number> }
  >;
};

/** A pack's index: page key → [offset, length], offsets counted after it. */
export type PackIndex = Record<string, [offset: number, length: number]>;

/** The pack holding one edition's pages; `hostWork` is a route index key. */
export const packKey = (hostWork: string, edition: string): string =>
  `pages/${hostWork}/${edition}.bin`;

/** A page's key within its edition's pack. */
export const pageKey = (
  route: PageRoute,
  path: string[],
  version: Version,
): string => `${route}\t${path.join("/")}\t${version}`;

/**
 * An edited response re-labelled as `version`: its `version` field rewritten.
 * The field is the first `"version":` in the text — it precedes the blocks, and
 * no metadata before it has such a key (and a string value could only contain
 * the pattern escaped).
 */
export const withVersion = (editedJson: string, version: Version): string =>
  editedJson.replace('"version":"edited"', `"version":"${version}"`);

/** Parse the route index, refusing one from another pipeline version. */
export const parseRoutes = (text: string): PageRoutes => {
  const routes = JSON.parse(text) as PageRoutes;
  if (routes.pipelineVersion !== PIPELINE_VERSION) {
    throw new Error(
      `pages were built by pipeline ${routes.pipelineVersion}; ` +
        `this is ${PIPELINE_VERSION}`,
    );
  }
  return routes;
};

export const gzip = (bytes: Uint8Array): Promise<Uint8Array> =>
  transform(bytes, new CompressionStream("gzip"));

export const gunzip = (bytes: Uint8Array): Promise<Uint8Array> =>
  transform(bytes, new DecompressionStream("gzip"));

const transform = async (
  bytes: Uint8Array,
  stream: CompressionStream | DecompressionStream,
): Promise<Uint8Array> =>
  new Uint8Array(
    await new Response(
      new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(stream),
    ).arrayBuffer(),
  );
