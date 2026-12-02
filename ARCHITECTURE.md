# The Early Text Computer — Architecture

For anyone changing the computer, human or otherwise. It covers how the code is
arranged and why, the invariants worth protecting, and where to put a new
feature. For what the routes do see the [API guide](./API.md); for the tool
surface, [the MCP guide](./MCP.md).

## Contents

- [The four layers](#the-four-layers)
- [The shape of the repository](#the-shape-of-the-repository)
- [Entry points](#entry-points)
- [The boundary](#the-boundary)
- [The core](#the-core)
- [The text engine](#the-text-engine)
- [Import discipline](#import-discipline)
- [The artefacts](#the-artefacts)
- [Testing](#testing)

## The four layers

Four layers stack upward: the **corpus** on disk → a swappable **reader** → the
**core** that answers every read/search/diff/frequency query over it → the
**HTTP and MCP servers** on top.

The keystone is the `Computer` interface ([src/types.ts](src/types.ts)): the
core's whole surface, with two interchangeable implementations — the in-process
one over the artefacts (`localComputer`) and the HTTP client that unwraps the
wire (`computerClient` in [src/client.ts](src/client.ts)). The servers are
written against `Computer` and do not care which they hold; the artefact cache
is an internal optimisation hidden entirely inside the core.

Two consequences worth stating, because they are what the interface buys:

- The MCP tools run in-process in production (no HTTP hop), but the same tool
  set runs over the network against a remote computer with no change.
- Every behavioural test drives the real `Computer` over an in-memory corpus, so
  the whole core beneath it can be rewritten without touching a test.

## The shape of the repository

```
src/
├── main.ts       # HTTP entry point (local: Deno.serve over the disk)
├── worker.ts     # HTTP entry point (Cloudflare Workers: over R2)
├── stdio.ts      # MCP-over-stdio entry point
├── build.ts      # artefact-build CLI
├── config.ts     # environment → settings
├── types.ts      # published: the wire contract and the Computer interface
├── client.ts     # published: the typed HTTP client
├── server.ts     # the HTTP shell: routing, serialization, the /mcp mount
├── ratelimit.ts  # per-client token bucket
├── mcp.ts        # the MCP server, over stdio and Streamable HTTP
├── tools.ts      # the corpus tools: definitions and handlers
├── render.ts     # responses → compact plain text
├── params.ts     # per-parameter validation, shared by both boundaries
├── requests.ts   # a raw key→value source → the typed *Params objects
├── scope.ts      # the one cross-parameter rule (editions vs edition)
└── core/         # everything below the Computer interface
```

Only `src/client.ts` and `src/types.ts` are published to JSR; the server and its
build artefacts are not.

Every module is ordered by the **stepdown rule**: the exports first, then the
helpers they call, then the helpers those call. A module reads top to bottom
from intent into detail.

## Entry points

Thin doers that wire a unit or two together and run; they carry no business
logic of their own.

- [src/build.ts](src/build.ts) — CLI: compile the corpus and warm the artefact
  cache on disk.
- [src/main.ts](src/main.ts) — HTTP: `openComputer`, then serve the REST + MCP
  routes.
- [src/worker.ts](src/worker.ts) — HTTP on Cloudflare Workers: `serveComputer`
  over the R2 binding (the deploy's `BUILD_ID` prefix, fronted by the Cache
  API), the same `createHandler`, whole GET responses cached per build, every
  response naming its build in `x-build-id` (the sites key their page caches on
  it), and the rate-limiting binding in place of the in-process bucket.
- [src/stdio.ts](src/stdio.ts) — the same corpus tools over MCP on stdio.
- [src/config.ts](src/config.ts) — environment → settings (corpus/artefacts
  dirs, port, rate limit), and the Worker's bindings → its settings; the core
  itself takes explicit paths.
- [src/types.ts](src/types.ts) + [src/client.ts](src/client.ts) — the public
  contract: the response types and the `Computer` interface (types.ts), and the
  typed HTTP client other repos import from JSR (client.ts).

## The boundary

Above the core, depending only on the `Computer` interface. Two surfaces receive
requests — the REST API and the MCP tools — and the design principle throughout
is **two boundaries, one contract**: everything they could disagree about is
factored into a module they both import.

- **`server.ts`** — the HTTP shell: it parses each request into a `Computer`
  method call and serializes the result, plus routing, rate limiting, and the
  `/mcp` mount. It holds no corpus logic; slug resolution, the canonical-edition
  default, scoping and pagination all live in the `Computer` it is handed.
  `ratelimit.ts` is the token bucket.
- **`mcp.ts`** — the MCP server: `createMcpServer` (a connectable `Server`, for
  stdio) and `createMcpHandler` (the stateless Streamable HTTP handler mounted
  at `/mcp`), both over a `Computer`. The HTTP handler builds its tool set once
  and makes a fresh `Server` + transport per request, because the web-standard
  transport is single-use.
- **`tools.ts`** — the corpus tools: one definition (name, description, JSON
  Schema) and one handler per tool, rendering through `render.ts`. This is the
  single source of truth for the tools the MCP server serves and the Companion
  configures its model with.
- **`params.ts` / `requests.ts` / `scope.ts`** — the request contract, shared.
  `params.ts` owns the per-parameter rules (an enum value must be on its list, a
  count must be a whole number at or above its floor, a flag must be a
  recognised truth word, a route accepts no parameter it does not name);
  `scope.ts` owns the one cross-parameter rule (`editions` chooses a universe,
  `edition` pins one printing and needs a `work`); `requests.ts` states each
  method's parameter list exactly once and builds the typed `*Params` object
  from a `RawSource` — a key→value lookup that is `p.get(key)` over HTTP and
  `input[key]` over MCP. Where a value comes from is the only thing that differs
  between the two boundaries.
- **`render.ts`** — the one rendering core: API responses → compact plain text,
  serving both the REST API's `?format=text` and the MCP tools' results. Block
  content goes through Markit's `renderText`; everything here is presentation
  only. Search highlights become `«…»` and editorial markup `[-deleted-]` /
  `{+inserted+}`, since `renderText` would otherwise hide both.

A malformed parameter throws `ParamError`, which each boundary translates into
its own idiom — a `400` over HTTP, an error result over MCP — rather than
silently substituting a default. Over-maximum counts are the deliberate
exception: they are clamped by the response builders, which is a documented
behaviour rather than a mistake.

`params.ts` and `scope.ts` are dependency-free by design (they import only the
wire types, which erase), so either boundary can validate without pulling in the
core.

## The core

- **`mod.ts`** — the front door, two ways in. `serveComputer(blobs)` is the
  serve path: a `Computer` over artefacts read through the `Blobs` port,
  trusting the build and never rebuilding (all a Worker runs).
  `openComputer(io, paths)` is the local path: rebuild the artefacts if stale,
  then `serveComputer` over the disk. The artefact format never escapes this
  seam, and the module imports no filesystem code.
- **`blobs.ts`** — the serve side's one storage port, read-only: `get`,
  `getText`, `getRange` by key, absent → null. In-memory (tests), R2 (the
  Worker, under a build prefix), and a Cache API layer over either; the
  filesystem implementation lives in `io.ts`.
- **`io.ts`** — the only module that touches the filesystem. The `Io` adapter is
  the build side (read the compiled corpus, fingerprint it, write the artefacts)
  plus `blobs(dir)`, the `Blobs` over an artefacts directory (`fsBlobs`, through
  `node:fs/promises`). Tests pass an in-memory `Io` over a dummy corpus.
- **`pipeline.ts`** — the two phase transitions over an `Io`:
  `buildArtefactsToDisk` (corpus → artefacts on disk) and `ensureArtefacts`
  (rebuild if stale, then report the manifest).
- **`artefacts.ts`** — the artefact-format authority: the types, version
  constants, freshness check, `serializeArtefacts`, and the parsers the serve
  side reads each table with (including the binary unit columns, `parseUnits`).
  It does no I/O of its own and imports neither side.
- **`build/`** — corpus → in-memory artefacts. `catalogue.ts` (scan the corpus
  through an injected `CorpusFs`, compile Markit, resolve `children` references
  and cascade metadata — how composite works like ETSS/FD/HE share text) and
  `builder.ts` (fold the corpus into the tables), `counts.ts` (the count
  tables), `queryIndex.ts` (the dictionary and merged postings), and `pages.ts`
  (render every reading response from the serialized tables, through `serve/`'s
  own builders).
- **`pages.ts`** — the pre-rendered page format: the route index, the
  per-edition packs, page keys, and the version relabelling both sides share.
- **`queryIndex.ts`** — the query index format: the dictionary's shards and
  entries, the postings files and their flag bits.
- **`serve/`** — artefacts → API responses. `pages.ts` (the pre-rendered reading
  pages: the route index, a small LRU of pack indexes, one byte range per page;
  and each work's compare entry, its blocks read by range), `tables.ts` (the
  tables, each read on first use and kept: the manifest and the unit columns for
  the block and token stores, plus the overlay and the citation and dictionary
  readers for search and the statistics), `queryIndex.ts` (the dictionary a
  shard at a time, under a small LRU, and the postings lists by range),
  `counts.ts` (the count tables, summed by range), `memo.ts` (the `once` and
  `lru` loaders), `store.ts` (lazy block, token-stream, similarity, and
  topic-model reads — the block-store LRU, the token stream's bounded range
  reads, and the cached document-term matrix and topic model, over `Blobs` — and
  catalogue lookups), `api.ts` (pure response builders), and `localComputer.ts`
  (the in-process `Computer`, awaiting only the tables each method needs).

## The text engine

`core/text/` is the pure text and search engine, behind `mod.ts` (its public
API; the leaves are internal). `build/` and `serve/` import only `text/mod.ts`.

- `text.ts` — plain-text extraction and highlight injection, one shared
  traversal.
- `tokenize.ts` — the tokenizer plus the spelling/form/lemma type layers;
  `readings.ts` resolves an occurrence to its dictionary reading.
- `search.ts` — query parsing, folding each word to its key through the
  dictionary, and phrase matching over sorted postings lists.
- `keywords.ts` — keyness: log-likelihood and log-ratio over a target's and a
  reference's summed counts.
- `collocations.ts` — positional co-occurrence around a node word, scored by
  G²/PMI/t-score.
- `similar.ts` — cosine similarity over the TF-IDF document vectors.
- `topics.ts` — aggregating the topic model's document-topic mix.
- `diff.ts` — Myers word/punctuation diff, block alignment by Markit ids.
- `compare.ts` — section-tree alignment between editions.
- `concordance.ts` — keyword-in-context lines.

The computer holds **no spelling or stemming heuristics of its own**. Word
identity (tokenization and folding) comes from `@earlytexts/corpus`, and
normalisation comes from the corpus's own register: a surface form's readings
are read at build time from `catalogue/dictionary.json` and the search-time
expansion runs over those. If a spelling should unite with another, that is an
edit to the corpus, not to this repository.

## Import discipline

Imports run strictly downward:

```
entry points → server.ts / mcp.ts → core/mod.ts → {build, serve} → text/mod.ts → artefacts.ts / types.ts
```

Storage is the one inversion: `build/` reaches the corpus only through the
`CatalogueReader` port, and `serve/` reads the artefacts only through `Blobs`.
`io.ts` implements both over the filesystem, `blobs.ts` over memory and R2, so
the rest of the tree is pure and testable with in-memory fakes. `worker.ts`
imports neither `io.ts` nor anything else that needs Deno or node compat.

## The artefacts

`deno task build` compiles the corpus and writes everything derived to
`ARTEFACTS_DIR`. The on-disk format is defined in
[src/core/artefacts.ts](src/core/artefacts.ts):

- `manifest.json` — pipeline version, corpus fingerprint, edition list, stats,
  build warnings.
- `catalogue.json` — the Author → Work → Edition metadata tree, and per edition
  a section skeleton (the composed section tree, including borrowed children,
  with titles/breadcrumbs/imported flags) whose nodes carry the unit indices of
  their blocks rather than the blocks themselves. The page build renders the
  text routes and the compare entries from it; no route reads it.
- `units.bin` + `units-cite.jsonl` — one row per block, as binary columns read
  whole with no parse (edition, token count, title flag, the byte range of its
  line in its edition's `blocks.jsonl`, where its citation sits), and the
  citation strings (section path and title, block id) as JSON lines, read by
  range for just the hits a page shows.
- `dictionary.json` + `dictionary.bin` + `postings-{exact,spelling,lemma}.bin` +
  `postings-original.bin` — the query index (see
  [src/core/queryIndex.ts](src/core/queryIndex.ts)). The dictionary, in 512 hash
  shards, holds every printed surface (its id, and the spelling and lemma of its
  default reading's first word and of the whole reading), every spelling key and
  every lemma key (one string can be all three), with each one's list ranges
  and, for a key, the surfaces it merges. A surface's readings come from the
  corpus register, or a lone identity reading when unregistered; a reading is a
  sequence of words (more than one for a contraction, `'tis` → "it is"), each a
  modern SPELLING and a citation LEMMA. The lists are (unit, position) Uint32
  pairs sorted by unit then position: per surface over the edited text, and
  merged per spelling key and per lemma key over every surface in that bucket.
  The position word's top bit flags a capitalised occurrence (for case-sensitive
  search) and, in a merged list, the next bit flags an occurrence whose resolved
  reading is the key (for the narrow net). The original file holds the same
  lists over the original text of the units with editorial markup
  (`overlay.json` names them), which an `original` search reads in place of the
  primary. A query word is one or two dictionary lookups and one list read; no
  vocabulary is loaded.
- `similar.bin` + `similar.json` — every `/similar` answer, ranked in advance.
  The build forms the document-term matrix (one sparse row per (edition,
  section) document of L2-normalised TF-IDF weights over lemmas; kept in memory,
  not written) and, for every target (each section, each edition, each work, per
  author), stores its top 200 neighbours as (document, score × 10,000) Uint32
  pairs. The JSON sidecar labels the documents and maps each target to its rows.
  A request reads the sidecar once, then only the rows it returns, by range;
  slicing the stored ranking equals ranking afresh, because the order is total.
- `topics.bin` + `topics.json` — the topic model (NMF over the document-term
  matrix): the document-topic mix as a dense Float32 matrix (one row per DTM
  document, each summing to 1), with the topic count, the document row labels,
  and each topic's top terms in the JSON sidecar. Trained at build time and read
  lazily by the `/topics` and `/topics/mix` routes.
- `counts.bin` + `counts.json` + `counts-lemma.json` + `counts-exact.json` —
  every edition's word counts, for keywords and the collocation totals. Per
  edition, four sparse vectors of (group, count) Uint32 pairs: the edited and
  original text, each counted by resolved lemma and by exact surface (an edition
  with no editorial markup shares its edited vectors). Also each kind's sums
  over the canonical editions and over all of them, and each edition's token
  count. Every scope these routes take resolves to a set of editions, so a
  request sums its editions' vectors, or takes a universe total less the
  editions outside the scope, whichever reads fewer bytes. Within each kind the
  canonical editions come first, so an author's default scope sits in one or two
  ranges. The labels files name the groups, and `counts-lemma-of.bin` gives each
  surface's default lemma group, which collocations count context words under.
- `pages.json` + `pages/catalogue.json.gz` + `pages/<host>/<work>/<edition>.bin`
  — every reading response rendered at build time: the catalogue, and per
  edition its index page, full text, and each section and section full text, in
  each version, gzipped and packed one object per edition behind a JSON index of
  byte ranges. A version that differs from the edited one only in its `version`
  field is not stored; the reader relabels the edited page. `pages.json` maps
  each work to its canonical edition and each pack's index length. The HTTP
  server sends a page's bytes as they are (`Content-Encoding: gzip`); the
  `Computer` methods parse them. `pages/works.bin` holds one JSON entry per work
  for the compare routes, which diff live: the work's authors and catalogue
  entry, and the file and byte range of every block its editions' sections name,
  so a section diff reads only its two sections' blocks.
- `tokens.bin` + `tokens-original.bin` — the token stream over the edited text
  (and over the original text of the units with editorial markup): every unit's
  tokens as surface ids (Uint32), in unit order, so a unit's run starts after
  the token counts of the units before it. Collocations read their node units'
  runs and concordance context sorts their occurrences' runs, by range:
  neighbouring runs as one read, at most 32 reads of at most 4 MB, four held at
  once, each dropped once visited. Surfaces are folded and sorted, so comparing
  ids orders context words as comparing the words does.
- `editions/<author>/<work>/<edition>/blocks.jsonl` + `text.txt` — each compiled
  block as a JSON line (search hits are read back by byte range), and the
  extracted plain text of every block (for rebuilding the index and future
  corpus analysis).

### The design invariant

`text.txt` is exactly the output of `blockText` over the compiled blocks, and
every stored offset points into it. Extraction and highlight-injection are the
same traversal ([src/core/text/text.ts](src/core/text/text.ts)), which is what
lets match offsets recorded at build time be mapped back into a block's
formatted structure at serve time with no stored offset map.

**Anything that changes extraction or tokenization must bump the version
constant next to it.** The pipeline version is stamped into the manifest, and
mismatched artefacts are rebuilt. The corpus's dictionary is folded into the
corpus fingerprint too, so a register-only edit rebuilds the artefacts.

### Freshness at boot

Locally, on boot the server checks the artefacts against the corpus (pipeline
version + content hash of the compiled catalogue and dictionary) and rebuilds
them itself if they are stale or missing, so running the artefact build ahead of
boot is an optimisation, not a requirement (the catalogue under `$CORPUS_DIR`
must already exist, though). The corpus is compiled into memory only to
(re)build the artefacts; once they are fresh the server runs entirely from them.
The Worker never checks or rebuilds: CI builds, uploads, and only then deploys.

Every route is answered from the artefacts, and nothing is read until a route
needs it: the catalogue and reading routes read their pre-rendered page (the
route index, the edition's pack index, one byte range; serve/pages.ts); the
compare routes read their work's entry in `pages/works.bin`, then their two
sections' blocks by byte range; search and the statistics add the unit columns,
then per query word a dictionary shard and one postings list by byte range, and
the citations of the page's hits; keywords reads only the manifest and the count
tables; collocations reads the node word's postings, its totals from the count
tables, and its node units' token runs, streamed in bounded spans; concordance
reads only its page's blocks, taking a context sort's order from the token
stream. Nothing reads the whole postings index.

A query word folds through the register as the corpus did, and each level has
its own lists, so the exact/spelling/form layers each cost one read. Search
ranks hits by BM25 (saturating term frequency, length-normalised by the per-unit
token counts; the `score` is opaque, only its ordering is contractual). Further
frequency and distribution measures can be derived from the same tables without
touching the pipeline.

## Testing

```sh
deno task test    # the suite, over an in-memory corpus
deno task check   # typecheck + lint + format check
```

The principle: **one fat behavioural seam, everything else thin wiring.** Every
read/search/diff/frequency behaviour is pinned once, through the `Computer`
interface, over a corpus authored in memory — so the entire core beneath it
(catalogue, build, codec, index, serve) is free to be refactored without
touching a test. The corpus is built in code, not on disk: `tests/corpus.ts`
provides a `corpus()` builder and `memoryCorpus` (a `CorpusFs` over a path →
`.mit` map), and `tests/helpers.ts`'s `openTestComputer` opens a `Computer` over
it through the real `openComputer` (artefacts kept in memory, no temp
directory).

- **`tests/core/`** — the behavioural seam, one file per `Computer` method
  (`catalogue`, `edition`, `section`, `compare`, `search`, `frequency`,
  `concordance`), each driving the shared in-memory `Computer`. This is where
  match levels, scoping, pagination, grouping, version handling, highlighting,
  diffs, navigation and not-found are all pinned. `cache_test.ts` knows the
  artefact cache exists — it pins the two properties the rest rely on being
  invisible: the codec round-trips, and a stale corpus is rebuilt while a fresh
  one is not. `tables_test.ts` pins the serve path's laziness (search reads only
  small tables whole, the dictionary and postings by range), that keywords read
  only the count tables and nothing reads the whole index, and missing-table
  reporting; `store_test.ts` the block store's LRU and the token streams.
- **`tests/wiring/`** — thin tests that the servers translate to and from the
  `Computer` correctly, not the corpus behaviour. `http_test.ts` (createHandler:
  routing, query parsing, status codes, headers, the rate limiter with an
  injected clock, the `/mcp` mount) and `mcp_test.ts` (createMcpServer through a
  real client: tool definitions, argument mapping, dispatch, error wrapping, and
  rendering).
- **`tests/io_test.ts`** — the real disk adapter (serialize → write → read →
  parse, the dictionary and postings read back, byte-range block reads, the
  freshness/replace guards) against a temp directory. **`tests/blobs_test.ts`**
  — the in-memory, R2, and Cache API `Blobs` (R2 and the cache faked
  structurally). **`tests/worker_test.ts`** — the Worker entry in-process with
  its bindings faked: the build prefix, response caching per build (successes
  only), the rate-limiting binding. `wrangler dev` covers the real runtime.
  **`tests/config_test.ts`** — environment → settings.
- **`tests/e2e/`** — one spawned-process test per entry point. Each materializes
  the in-memory corpus to a temp directory, then runs `build.ts` / `main.ts`
  (driven through the typed client plus the `/mcp` mount) / `stdio.ts` (driven
  by a real MCP client over stdin/stdout) — just enough to prove the wiring (env
  → config, the Deno io adapter, `Deno.serve`, the MCP transports) holds.

The shared corpus (`testCorpus()`) is a miniature one — two authors; a
single-file work, a three-edition work with textual variants and inline
formatting, a composite work borrowing another work's text, and an unimported
stub. Its variants and inflections are deliberate, so behaviours like match
levels and grouping stay observable in real output. Only the `io` and `e2e`
tests reach the disk.

The core keeps **100% coverage**: run `deno task test:coverage` after every
change, and if coverage drops, add tests or delete the unreachable code until it
is back. The full check before finishing is `deno task test`, `deno task check`
and `deno task fmt:check` — all three run in CI, along with
`deno publish --dry-run`.
