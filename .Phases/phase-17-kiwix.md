# Phase 17 — Kiwix Offline Library

Read `VIBE.md`, `.Phases/00-contracts.md`, and `ARCHITECTURE.md`. Follow the workflow in contracts §10.

## Goal

Offline knowledge base search via `kiwix-serve`. The LLM can search Wikipedia, documentation, and other ZIM archives without internet access. Results are grounded — the model answers from what it read, with sources cited in the transcript.

## In scope

### Kiwix connection

- Connect to a `kiwix-serve` instance via `KIWIX_BASE_URL` (default `http://localhost:8080`)
- Health check on boot — if unreachable, tool is disabled (not an error)
- List available ZIM archives from the server

### Search tool

- LLM-callable search tool, sequentially executed with the same live-only pattern as web search (Phase 16); only server-owned current-turn generation-state results enter the next provider request, never canonical historical tool blocks. Conversation existence/non-deletion is the first eligibility check; when deletion wins before the terminal barrier, active work is aborted and every new external Kiwix request or canonical append is prevented, while an already-enqueued terminal outcome drains unchanged exactly once only in the surviving process; after crash, queues are lost and deleted records use 404 fallback.
- Query goes to kiwix-serve's search endpoint
- Returns article titles, snippets, and URLs
- Full article content fetched and injected into context
- Results cached per query hash

### Grounding

- When the LLM uses kiwix results, sources are cited in the response
- Tool call and results appear as `tool` block in the transcript using the grammar in contracts §3.4 and `docs/ADR-0001-tool-blocks-v1.md`; canonical tool blocks are never replayed into later prompts
- User sees which archive was searched and what articles were found
- "Grounded in: Wikipedia (3 articles)" indicator on the response

### Archive management (admin)

- Admin UI shows connected kiwix-serve instance status
- List of available archives with enable/disable toggles
- Per-archive enable/disable controls which archives the LLM can search through global `disabledArchives`; matching uses exact decoded `arguments.archive`, or the server-selected default when absent, and eligibility is rechecked before every call. **These archive toggles extend Phase 9's global settings store, admin validation, and atomic-write rules; Phase 17 does not create a second global store.** Per-conversation `.tools.json` writes and live wiring remain Phase 16–17 responsibilities, with any disable winning and missing-sidecar defaults applying only to existing, non-deleting conversations.

### Configuration

- `KIWIX_BASE_URL=http://localhost:8080`
- `KIWIX_ENABLED=true|false` (default `false`)
- `KIWIX_DEFAULT_ARCHIVES=wikipedia_en_all` (comma-separated)
- `KIWIX_MAX_RESULTS=5`

## Out of scope

- Running kiwix-serve itself (external dependency)
- Downloading ZIM files
- Custom archive creation
- Full-text search across multiple archives simultaneously

## Required tests

- Kiwix unreachable → tool disabled, no error
- Search returns results from enabled archive
- Disabled archive not searched
- Article content fetched and injected
- Source citation appears in transcript
- Admin can toggle archives
- Cache hit on repeated query
- Exact outgoing-request budget checks, including Kiwix tool-definition and full-article costs plus authoritative counting-source/fallback behavior. Post-`202` overflow sends no further provider request, preserves nonempty partial reasoning/content and the actual Kiwix tool status/partial result, uses empty bodies only when output is absent, fails the parent, and, for a successful Canonical commit, emits terminal `error.code: CONTEXT_TOO_LARGE` with null conflict; for an Unpersisted conflict, the exact `noWriteCause` mapping governs (`canonical_write_failed` → `failed`/`INTERNAL`/`INTERNAL`), with the actual `canonicalPersisted`/`contentOrigin` disposition. Combined overflow plus proven pre-rename EIO proves `INTERNAL`/`INTERNAL` with empty Unpersisted content, while successful canonical commit retains `CONTEXT_TOO_LARGE` and partial content
- Default/archive-specific disable matching and per-call settings rechecks
- Settings-ownership tests proving archive toggles reuse Phase 9's global store/validation while only per-conversation sidecar writes belong to Phase 17
- Present-but-invalid/unreadable sidecar tests (bad JSON, extra keys, duplicate/invalid names, and non-ENOENT read failure) proving safe logging, all-tools-disabled fail-closed behavior, no Kiwix request, and no automatic rewrite to `[]`
- Deletion-versus-eligibility races for the only two live orderings: mark before the atomic barrier allows no new Kiwix request/append and aborts/discards active work/results; barrier + terminal enqueue before mark drains the committed outcome unchanged exactly once. A separate crash-before-any-client-attach case with a mark before terminal enqueue proves read-only associated outcome/recoveryIntent schema and abort-condition validation first, deletion without append, disposable cleanup, and subsequent 404 canonical fallback with no terminal push; missing/unknown/mismatched evidence aborts with artifacts preserved. Orphan WAL/missing required evidence aborts startup
- Historical tool blocks remain skipped with zero prompt cost after provider or archive changes

## Acceptance

All gates pass. `ARCHITECTURE.md` updated with kiwix integration. `README.md` documents setup.

Commit: `feat(phase-17): kiwix offline library search`
Tag: only when explicitly requested by the owner; otherwise leave the local phase branch untagged

Deliver the phase report and **STOP**.
