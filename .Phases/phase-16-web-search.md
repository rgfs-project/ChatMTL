# Phase 16 — Web Search

Read `VIBE.md`, `.Phases/00-contracts.md`, `ARCHITECTURE.md`, and `docs/research/unsloth-web-search-findings.md`. Follow the workflow in contracts §10. The authoritative inventory is 17 phases; research-document references to Phases 18/19 are historical and add no implementation phases.

## Goal

Server-side web search tool the LLM can invoke during generation. No API keys — scrapes public search engines. Privacy-respecting engines first. Fetches full page content, not just snippets.

## In scope

### Search provider

- Use `ddgs` library (or equivalent) — no API keys, no accounts
- Tiered engine ordering: privacy-respecting engines first (DuckDuckGo, Brave, Mojeek, Startpage), commercial as fallback
- Search-engine calls are server-side only; the browser never calls search engines directly. Users may see their own queries and results in the canonical transcript
- Results cached per query hash for the session duration

### Page fetching

- Fetch full page content for top results, not just snippets
- Extract readable text (strip boilerplate, nav, ads)
- Cap page text based on model context window
- Respect `robots.txt` and domain block lists

### Tool integration

- Search is a tool the LLM can call sequentially during generation; only server-owned live current-turn generation-state results are injected into the next provider request, never canonical historical tool blocks
- Tool call and results appear in the transcript as a `tool` block type using the grammar in contracts §3.4 and `docs/ADR-0001-tool-blocks-v1.md`; canonical tool blocks are never replayed into later prompts
- User sees what was searched and what was found
- Search can be disabled per-conversation through `chats/<conversation-uuid>.tools.json` or globally through `_system/settings.json`; any disable wins and eligibility is rechecked before every call. **Phase 16 owns per-conversation sidecar writes and live wiring; Phase 9 owns global settings writes.** The first eligibility check is conversation existence/non-deletion under the conversation lock; a missing sidecar never re-enables a deleted conversation. When deletion wins before the terminal barrier, active work is aborted and every new external search/page fetch or canonical append is prevented; an already-enqueued terminal outcome drains unchanged exactly once only in the surviving process; after crash, queues are lost and deleted records use 404 fallback.

### Domain policies

- Admin-configurable allow/block lists
- Default: block known malware/phishing domains
- SSRF protection applies to all fetched URLs (existing INV-19)

### Configuration

- `WEB_SEARCH_ENABLED=true|false` (default `false`)
- `WEB_SEARCH_ENGINES=duckduckgo,brave,mojeek` (ordered list)
- `WEB_SEARCH_MAX_RESULTS=5`
- `WEB_SEARCH_PAGE_CONTENT_MAX=8000` (chars per page)

## Out of scope

- Image search
- News search
- A separate search-history index or cross-conversation search-history feature (canonical transcript tool blocks are not a separate index)
- Custom search engine APIs (SerpAPI, etc.)

## Required tests

- Search returns results from privacy-first engine
- Fallback to secondary engine on failure
- Page content extraction strips boilerplate
- Domain block list enforced
- SSRF protection on fetched URLs
- Search disabled → tool not available to LLM
- Tool call appears in transcript
- Cache hit on repeated query
- Invalid admission causes no external side effect; unknown/disabled/schema-mismatched calls return structured failed results
- Settings are rechecked per call and historical tool blocks remain skipped with zero prompt cost after provider changes
- Exact outgoing-request budget checks, including fixed tool-definition cost, authoritative counting-source/fallback behavior, and post-`202` overflow terminal behavior with **nonempty partial reasoning and content preserved**, actual tool status/partial result preserved, empty bodies only when the corresponding output is absent, no further provider request, and, for a successful Canonical commit, terminal `error.code: CONTEXT_TOO_LARGE` with null conflict; for an Unpersisted conflict, the exact `noWriteCause` mapping governs (`canonical_write_failed` → `failed`/`INTERNAL`/`INTERNAL`), with the actual `canonicalPersisted`/`contentOrigin` disposition. Combined overflow plus proven pre-rename EIO proves `INTERNAL`/`INTERNAL` with empty Unpersisted content, while successful canonical commit retains `CONTEXT_TOO_LARGE` and partial content
- Deletion-versus-eligibility races for the only two live orderings: mark before the atomic barrier aborts active search/fetch work, allows no new external request/append, and discards results; barrier + terminal enqueue before mark drains the committed outcome unchanged exactly once. A separate crash-before-any-client-attach case with a mark before terminal enqueue proves read-only associated outcome/recoveryIntent schema and abort-condition validation first, deletion without append, disposable cleanup, and subsequent 404 canonical fallback with no terminal push; missing/unknown/mismatched evidence aborts with artifacts preserved. Orphan WAL/missing required evidence aborts startup
- Settings-ownership tests proving Phase 16 writes only the per-conversation sidecar and consumes Phase 9's global store without taking ownership of global admin writes
- Present-but-invalid/unreadable sidecar tests (bad JSON, extra keys, duplicate/invalid names, and non-ENOENT read failure) proving safe logging, all-tools-disabled fail-closed behavior, no external request, and no automatic rewrite to `[]`

## Acceptance

All gates pass. `ARCHITECTURE.md` updated with search tool architecture. `README.md` documents configuration.

Commit: `feat(phase-16): server-side web search tool`
Tag: only when explicitly requested by the owner; otherwise leave the local phase branch untagged

Deliver the phase report and **STOP**.
