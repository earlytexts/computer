/**
 * The pre-rendered reading pages over HTTP: the reading routes and the
 * catalogue send their stored gzipped bytes as they are, and those bytes are
 * exactly the JSON of the `Computer` result the same request would return (the
 * page builder and the in-process methods share one stored response, and the
 * behavioural suite pins that response through `Computer`).
 */

import { assert, assertEquals } from "@std/assert";
import { createHandler } from "../../src/server.ts";
import {
  gunzip,
  packKey,
  type PageRoutes,
  PAGES_JSON,
} from "../../src/core/pages.ts";
import type { SectionSummary, Version } from "../../src/types.ts";
import { openTestComputer, testData } from "../helpers.ts";

const VERSIONS: Version[] = ["edited", "original", "both"];
const decoder = new TextDecoder();

const setup = async () => {
  const { computer, pages } = await openTestComputer();
  return { computer, handle: createHandler({ computer, pages }) };
};

/** The body a client sees, gzipped on the wire or not. */
const body = async (response: Response): Promise<string> => {
  const bytes = new Uint8Array(await response.arrayBuffer());
  return decoder.decode(
    response.headers.get("content-encoding") === "gzip"
      ? await gunzip(bytes)
      : bytes,
  );
};

const paths = (sections: SectionSummary[]): string[][] =>
  sections.flatMap((s) => [s.path, ...paths(s.children)]);

Deno.test("every reading page is the Computer's JSON, gzipped as stored", async () => {
  const { computer, handle } = await setup();
  const get = (path: string, gzip: boolean) =>
    handle(
      new Request(`http://localhost${path}`, {
        headers: gzip ? { "accept-encoding": "gzip, br" } : {},
      }),
    );
  const check = async (path: string, expected: unknown) => {
    const zipped = await get(path, true);
    assertEquals(zipped.status, 200, path);
    assertEquals(await body(zipped), JSON.stringify(expected), path);
    // A client that does not take gzip gets the same JSON, decoded.
    const plain = await get(path, false);
    assertEquals(plain.headers.get("content-encoding"), null);
    assertEquals(await plain.text(), JSON.stringify(expected), path);
  };

  const catalogue = await computer.catalogue();
  const zipped = await get("/catalogue", true);
  assertEquals(zipped.headers.get("content-encoding"), "gzip");
  assertEquals(zipped.headers.get("vary"), "accept-encoding");
  await check("/catalogue", catalogue);

  let checked = 0;
  for (const author of catalogue.authors) {
    for (const work of author.works) {
      const base = `/authors/${work.hostSlug}/${work.slug}`;
      for (const { slug } of work.editions) {
        for (const version of VERSIONS) {
          const q = `?version=${version}`;
          const edition = await computer.edition(
            work.hostSlug,
            work.slug,
            slug,
            version,
          );
          await check(`${base}/${slug}${q}`, edition);
          await check(
            `${base}/${slug}/full${q}`,
            await computer.fullText(work.hostSlug, work.slug, slug, version),
          );
          for (const path of paths(edition!.sections)) {
            const at = `${base}/${slug}/${path.join("/")}`;
            await check(
              `${at}${q}`,
              await computer.section(
                work.hostSlug,
                work.slug,
                slug,
                path,
                version,
              ),
            );
            await check(
              `${at}/full${q}`,
              await computer.sectionFullText(
                work.hostSlug,
                work.slug,
                slug,
                path,
                version,
              ),
            );
            checked++;
          }
        }
      }
    }
  }
  assert(checked > 10);
});

Deno.test("a version is stored only when relabelling the edited page cannot give it", async () => {
  const { files } = await testData();
  const routes = JSON.parse(
    decoder.decode(files.get(PAGES_JSON)!),
  ) as PageRoutes;
  let stored = 0;
  let relabelled = 0;
  for (const [hostWork, { editions }] of Object.entries(routes.works)) {
    for (const [slug, length] of Object.entries(editions)) {
      const pack = files.get(packKey(hostWork, slug))!;
      const keys = Object.keys(
        JSON.parse(decoder.decode(pack.subarray(0, length))),
      );
      for (const key of keys.filter((k) => k.endsWith("\tedited"))) {
        const other = key.replace(/edited$/, "original");
        if (keys.includes(other)) stored++;
        else relabelled++;
      }
    }
  }
  // The fixture has both kinds: editions with corrections, and without.
  assert(stored > 0 && relabelled > 0, `${stored} stored, ${relabelled} not`);
  const { computer } = await setup();
  assertEquals(
    (await computer.edition("test", "solo", undefined, "both"))!.version,
    "both",
  );
});

Deno.test("unknown pages are not found, and text format still renders", async () => {
  const { handle } = await setup();
  const get = (path: string) => handle(new Request(`http://localhost${path}`));
  for (
    const path of [
      "/authors/nobody/tw",
      "/authors/test/nope",
      "/authors/test/tw/1999",
      "/authors/test/tw/no/such/section",
      "/authors/test/tw/no/such/section/full",
      "/authors/test/tw/constructor",
    ]
  ) {
    const response = await get(path);
    assertEquals(response.status, 404, path);
    assertEquals((await response.json()).error, "not found");
  }
  const text = await get("/authors/test/tw?format=text");
  assertEquals(text.headers.get("content-type"), "text/plain; charset=utf-8");
  assert((await text.text()).length > 0);
});
