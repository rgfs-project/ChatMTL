# ChatDS Architecture

> This document is updated at the end of each phase. It maps invariants to their enforcement location and test coverage.

## Status

**Current phase**: Phase 5 — Providers and models (implemented locally; independent implementation review and any tag decision are coordinated by the parent)
**Next phase**: Phase 6 — Production streaming and durable generation

---

## System Overview

ChatDS is a self-hosted, multi-user chat application with:

- **Canonical Markdown storage** — Conversations are human-readable Markdown files
- **Server-owned generation** — The server manages LLM lifecycle, not the browser
- **Provider boundary** — validated multi-provider configuration, authoritative `(providerId, modelId)` pairs, discovery caching, and SSRF-guarded OpenAI-compatible transport implemented in Phase 5
- **Single-process deployment** — No distributed coordination required or supported

Phase 5 retains canonical per-user accounts, server-side authenticated sessions, and owner-scoped conversation/generation services while sharing one provider registry across those owners. Conversations remain provider-independent; administrator provider editing, non-OpenAI-compatible kinds, and Phase 6 durable generation behavior are not implemented. Admin routes/UI, email reset/verification, OAuth, and non-auth rate limiting also remain outside the current phase.

See `.Phases/00-contracts.md` for the authoritative specification.

---

## Storage Layout

```
data/
├── <user-uuid>/
│   ├── user.json                    # Account record (Phase 4)
│   ├── chats/
│   │   ├── <conversation-uuid>.md         # Canonical conversation (Phase 3)
│   │   ├── .<conversation-uuid>.deleting  # Durable deletion mark; never indexed
│   │   └── <conversation-uuid>.tools.json # Canonical per-conversation tool settings
│   ├── attachments/<uuid>/          # File attachments (Phase 11)
│   │   ├── blob
│   │   └── meta.json
│   └── index/chats.json             # Derived index (Phase 3)
└── _system/
    ├── users.index.json             # Username → UUID map (Phase 4)
    ├── sessions/<sha256>.json       # Server-side sessions (Phase 4)
    ├── generations/<uuid>.json      # Generation checkpoints (Phase 6)
    ├── generations/<uuid>.wal.jsonl  # fsynced output WAL (Phase 6)
    ├── providers.json               # Canonical provider config + plaintext secrets (0600)
    ├── settings.json                # Admin settings (Phase 9)
    └── audit/<yyyy-mm>.jsonl        # Admin audit log (Phase 9)
```

**Status**: Phase 3 canonical conversation storage is implemented; Phase 4 adds canonical `<user-uuid>/user.json` accounts and derived `_system/users.index.json`. Usernames are validated, normalized to lowercase, and unique case-insensitively under the process-wide registry lock. The username index is rebuilt from canonical accounts at startup and when missing/invalid; it is never authoritative. `StoragePaths`/`DataPaths` are the only path constructors and accept canonical lowercase UUIDs before asserting containment in `DATA_DIR`. Canonical writes use same-directory temporary files, file `fsync`, rename, and parent-directory `fsync` where supported. Keyed in-process locks serialize every account/conversation mutation, including deletion. Startup removes only recognized old temp files, completes a read-only canonical/deletion-mark inventory, resumes validated marks, and removes validated orphan sidecars before requests. Any known or uncertain cleanup/inventory failure aborts startup. Each derived conversation index is queued, dirty-marked, atomically replaced, and rebuildable for every account with `npm run index:rebuild`. `_system/sessions/<sha256>.json` contains disposable server-side session records named only by the SHA-256 hash of the random login token; raw login tokens are never stored. The independent raw CSRF secret remains only in mode-`0600` server-side session records so session status can return the same synchronizer token. Phase 5 adds canonical `_system/providers.json` (mode `0600`, containing provider API keys). A missing file bootstraps one `local` entry from `LLAMA_BASE_URL`/`LLAMA_API_KEY` (or an empty authoritative list when no legacy URL exists); once present, the file is authoritative and invalid entries are disabled and logged without aborting startup.

Windows does not expose usable directory `fsync` in Node, and rename-over-existing semantics differ; this caveat does not change the single-process limitation or backup requirement. POSIX directories are `0700` and files `0600`.

---

## Conversation Format

**Format version**: 1 (frozen after Phase 3)

**Implemented in Phase 3:** contracts §3.5's valid canonical body model and streaming normalization are enforced before live emission or persistence. Serialization applies the owner-approved CR stuffing rule to each body plus its framing separator (`\r\n` → `\r\r\n`); framing remains LF and the parser's global CRLF → LF normalization removes exactly one stuffed CR. Raw-input normalization and valid-model round trips are separate test domains. INV-21's later exactly-once WAL unit remains canonical-model UTF-8 bytes, not raw provider wire bytes; WAL/checkpoint recovery is not implemented in Phase 3.

Conversations are Markdown files with:

- YAML front matter: `formatVersion`, `title`, `createdAt`, `updatedAt`
- HTML comment delimiters: `<!-- cc:type id=... -->`
- Block types: `system`, `user`, `reasoning`, `assistant`, `tool` (added before the Phase 3 freeze by ADR-0001)

**Status**: Implemented for the Phase 3 format freeze; the parent coordinates any tag/release decision. `shared/src/conversation-format.ts` strictly parses and purely serializes all five block types and every v1 attribute, validates tool-owned decoded domains and JSON arguments, preserves legacy `provider`/`model` escaped-surrogate values, and returns typed malformed results separately from filesystem errors. `shared/src/conversation-format.test.ts` contains example, grammar, normalization, legacy round-trip, fast-check, multi-message CR, and 2,341-case exhaustive valid-model tests; an additional independent 8,734-case exhaustive run completed with zero failures.

See contracts §3 for the complete specification.

---

## API Conventions

- JSON only (except SSE and attachments)
- Strict request validation (Zod), unknown fields rejected
- Explicit response DTOs
- Canonical error contract
- Cross-user access → 404

**Status**: Established in Phase 1; extended for provider/generation routes in Phase 2, persistent conversation/generation routes in Phase 3, authenticated owner-scoped routes in Phase 4, and pair-aware provider/model routes in Phase 5

Phase 1 enforcement points:

- **Canonical error contract** — `shared/src/errors.ts` (`ErrorCode` with the
  Phase 1 codes `VALIDATION`, `NOT_FOUND`, `PAYLOAD_TOO_LARGE`, `INTERNAL`,
  plus the explicit `createErrorBody` DTO builder). `server/src/errors/app-error.ts`
  carries status/code/details; `server/src/middleware/error-handler.ts` maps
  `AppError` and known body-parser failures explicitly: malformed JSON,
  unsupported charset/content encoding, aborted bodies, and inconsistent body
  lengths → `VALIDATION`; oversized bodies → `PAYLOAD_TOO_LARGE`. Unknown
  errors and unrecognized HTTP statuses → logged `INTERNAL`, never a generic
  400, with no internals exposed. `server/src/middleware/not-found.ts` returns
  the canonical 404. JSON body limit: 100kb (`server/src/app.ts`).
- **Request validation** — `server/src/validation.ts`: `strictObject()`
  (Zod strict objects reject unknown fields) + `validateBody()` middleware;
  validated data replaces `req.body`. Failure details list field paths and
  messages only, never values.
- **Response DTOs** — responses are built from explicit DTOs in `shared/src/`
  (e.g. `createHealthResponse`); internal records are never spread into
  responses. `GET /api/health` returns exactly `{ status: "ok", version }` and
  exposes no environment values, paths, or dependency versions.
- **Configuration** — `server/src/config.ts` validates `PORT`, `DATA_DIR`,
  `NODE_ENV`, `LOG_LEVEL` once at boot and fails fast with a clear message.
- **Logging** — `server/src/logger.ts`: structured JSON lines with levels and
  deep redaction of secret/token/cookie/password/authorization/API-key fields
  (including HTTP headers via `redactHeaders`). Message content is never logged.
- **Express 5** native async error handling; no wrapper libraries. Server
  binds loopback only; graceful SIGINT/SIGTERM shutdown in
  `server/src/shutdown.ts`.

Phase 2 enforcement points:

- **Strict generation input** — `server/src/routes/generations.ts` uses strict
  Zod objects for `{ model, messages }`, nested message roles/content, and the
  empty cancel body. Unknown fields are rejected before provider discovery or
  generation starts. `rejectUnparsedBody()` (`server/src/validation.ts`,
  mounted in `server/src/app.ts` after `express.json()`) rejects any supplied
  body that was not parsed as JSON (e.g. `text/plain`), so unparsed bytes
  cannot reach a handler as `undefined` and slip past the optional cancel
  schema; a genuinely empty cancel request remains valid.
- **Explicit safe DTOs** — `shared/src/generation.ts` defines model, created,
  snapshot, and delta DTOs plus runtime guards. Routes rebuild responses
  field-by-field; upstream model fields, request messages, credentials, raw
  chunks, and upstream error bodies are never serialized.
- **Normalized failures** — `server/src/providers/errors.ts` and
  `server/src/errors/app-error.ts` map only `PROVIDER_UNAVAILABLE` (502),
  `PROVIDER_ERROR` (502), `PROVIDER_TIMEOUT` (504), `MODEL_NOT_FOUND` (400),
  and `GENERATION_NOT_FOUND` (404), with fixed safe messages and no details.
- **SSE convention** — `server/src/routes/generations.ts` sets the required
  headers, removes content encoding, emits numeric monotonically increasing
  per-generation ids, and sends `: ping` comments at a configurable interval
  no greater than 15 seconds. Event names are `snapshot`, `content`,
  `reasoning`, and `terminal`.

Phase 3 enforcement points:

- **Strict conversation and generation input** — `server/src/routes/conversations.ts` accepts only an empty create body or a title-only patch. `persistentGenerationInputSchema` accepts exactly `{ conversationId, model, content }`. Unknown fields and client-supplied `createdAt`/`updatedAt` are rejected; storage owns both timestamps. Persistent-generation body-parser and schema failures carry `details.persistence: "none"`, while post-append/pre-acceptance failures retain `details.persistence: "user-appended"` and the exact `userMessageId`.
- **Explicit conversation DTOs** — `shared/src/conversation.ts` and `conversation-guards.ts` define field-by-field list/detail/block DTOs and runtime guards. Internal storage records, paths, provider data, and upstream payloads are never spread into responses.
- **Configured identity only (legacy Phase 3 adapters)** — Phase 3 used validated `LOCAL_USER_ID`; headers, query, body, and route params never selected a user directory. Phase 4 removes this resolver from production composition and retains it only for explicit CLI adoption.
- **Canonical errors** — malformed content maps to `CONVERSATION_MALFORMED`; filesystem failures remain I/O errors and map to safe `INTERNAL`, never to malformed content or path-leaking responses.

Phase 4 enforcement points:

- **Public/protected route inventory** — only health, login, register, and session status are public. Every other implemented route mounts `requireAuth`; every protected mutation also mounts `requireCsrf`. `server/src/testing/route-inventory.ts` recursively enumerates the actual Express router and `server/src/routes/authz.test.ts` asserts the inventory and live 401/CSRF behavior so a future route cannot silently omit either guard. Unknown routes remain canonical 404s.
- **Server-side identity** — `req.auth` is populated only from the session cookie and canonical user record. Conversation/generation routes and service façades require that user id; request headers, query, body, and route params never select identity or a user-directory segment. A source regression test rejects request-derived identity and production `LOCAL_USER_ID` resolution.
- **Explicit auth DTOs/errors** — `shared/src/auth.ts` defines strict public user/session/register DTOs and runtime guards. Phase 4 adds `UNAUTHENTICATED`, `FORBIDDEN`, `CSRF_INVALID`, `CONFLICT`, `REGISTRATION_CLOSED`, and revision-11 `RATE_LIMITED`; responses and logs exclude password hashes, raw tokens, CSRF secrets, and provider credentials.
- **Owner-scoped resources** — production conversation/generation façades require `userId` at storage/service boundaries. Generation records include `ownerId`; cross-user read/write/delete/submit/observe/snapshot/cancel returns 404. Single-user adapters exist only as explicit legacy-test wiring with constant server-side test identity.

Phase 5 enforcement points:

- **Authoritative pairs** — `persistentGenerationInputSchema` adds optional `providerId` (default `local` only for Phase 3/4 compatibility); the active client sends it explicitly. `ProviderRegistry.validatePair()` validates the opaque `(providerId, modelId)` pair before cap queue/reservation/append, refreshes exactly once on a miss, preserves model/provider error precedence at cap, and rechecks under the conversation dispatch lock. Unknown providers add `PROVIDER_NOT_FOUND` (400); rejected endpoints add `ENDPOINT_NOT_ALLOWED` (400). Pre-append failures carry `details.persistence: "none"` and have no cap or canonical-append side effect.
- **Non-sensitive reading routes** — authenticated `GET /api/providers` returns only id/name/status/capabilities/source metadata; authenticated `GET /api/models` returns provider groups with `stale` and `ready | stale | unavailable | disabled` states. Neither DTO contains `baseUrl`, `apiKey`, upstream fields, or credentials. An actually empty registry retains Phase 2/3 `PROVIDER_UNAVAILABLE`; configured unreachable providers instead have unavailable/empty groups. Legacy embedders that do not supply a registry retain the flat Phase 2/3 models DTO.
- **Post-acceptance disposition** — pair-aware snapshots add `providerId` and safe `error` fields without changing the frozen conversation format. Dispatch invalidation after `202` sends no new provider call, follows guarded terminal `failed` with the actual safe code and preserved valid partial output, and never becomes a post-acceptance HTTP 400. Phase 6 durability/disposition fields remain unimplemented.

See contracts §§5–6 for details.

---

## Generation Lifecycle

**Status**: Phase 3 canonical persistence and process-local generation acceptance are implemented; Phase 5 adds authoritative provider/model pairs and verified capability policy. Phase 6 durable checkpoints, WAL, replay, `commitPending`, `evictedAt`, durable recovery, and `latestAttempt` remain unimplemented.

### Phase 3 persistent generation and conversations (implemented)

- **Production composition** — `server/src/composition.ts` wires validated config → provider → `ConversationStorage` → `ConversationIndex` → `PersistentGenerationManager` → app. The entry point awaits storage/index readiness before listening and closes the manager if startup fails. The legacy `GenerationManager` remains only for direct Phase 2 consumers and its existing tests; production uses the persistent manager and its strict `{ conversationId, model, content }` API.
- **Admission and locking** — `startConversation()` holds the requester conversation lock through parent/active/model validation, cap-queue revalidation, reversible reservation, durable user append, exact prompt assembly/truncation/budgeting, and in-memory acceptance. Lock order is conversation → process-wide cap queue → generation; provider I/O occurs after lock release and after the server attempts `202`. Shared coordinator checks include every owner and key identity by `DATA_DIR` + local user + conversation, so equal UUIDs in different user directories do not conflict. Full submissions never select or evict a victim.
- **Exact initial prompt** — `server/src/generations/prompt.ts` reads canonical history only, puts all system messages first, includes user/assistant bodies in order, skips reasoning, empty assistants, and every tool block, and logs only the omitted-tool count. The provider and budget share `serializeProviderChatRequest()`. With live context/counting evidence UNVERIFIED, the budget is `DEFAULT_CONTEXT_TOKENS - MAX_OUTPUT_TOKENS` and counting is exactly `ceil(UTF8ByteLength(exactSerializedRequestBody) / 3)`. Only oldest eligible non-system history is dropped. Exhaustion returns `422 CONTEXT_TOO_LARGE` before acceptance/provider/`202`, leaves only the durable user, and releases the reservation.
- **Acceptance and terminal write** — acceptance is an in-memory record with server-minted generation/user/assistant ids and the exact request snapshot. `finalize()` freezes deltas before its first await, rechecks parent existence/deletion/validity under the conversation lock, and calls `appendTerminalLocked()` for one atomic tool → optional reasoning → assistant mutation with mapped status/provider/model. Markdown rename precedes terminal notification. Cancellation/deletion/dispatch races recheck the barrier and abort signal so late deltas and new external calls are excluded. A crash before terminal Markdown is the explicit exception: the durable user remains unanswered, with no assistant and no recovery claim.
- **Capacity and timestamps** — accepted records plus reservations count toward `GENERATION_CAP`. Independent housekeeping alone evicts eligible terminal records by `(terminalAt, generationId UUID)` across coordinated owners; active work is never cancelled or evicted. `terminalAt` is captured once as non-negative safe-integer Unix epoch milliseconds. Invalid present values abort housekeeping before expiry/order, and an old optional value on nonterminal work never makes it eligible.
- **Deletion and sidecars** — deletion first renames canonical Markdown to `.<uuid>.deleting`, then aborts registered work, removes the marked Markdown, removes the sidecar, and invalidates the derived index. The alternative ordering—terminal enqueue before the mark—drains once without a second event. Sidecar reads require an existing valid nondeleted parent; missing means no disables only in that case, while invalid or unreadable present content disables every tool and remains byte-identical. Orphan cleanup trusts only validated filenames, never orphan JSON.
- **Named tests** — `server/src/generations/persistent-generation-manager.test.ts` covers acceptance under lock, lost `202`, exact request snapshots, initial budget ordering, shared/two-user cap behavior, model refresh/revalidation, cancellation/dispatch/deletion races, status mapping, crash exception, timestamps, and housekeeping. `server/src/generations/prompt.test.ts` proves byte-identical with/without-tool requests at full and truncated budgets. `server/src/storage/conversation-storage.test.ts` covers atomic failure, concurrent appends, temp/inventory faults, malformed/I/O separation, deletion marks, and sidecars. `server/src/routes/*` and `client/src/ConversationPanel.test.tsx` cover HTTP and UI behavior; `scripts/verify-persistence.ts` exercises real HTTP/SSE restart/rebuild/corruption/delete flows.

### Phase 3 client state ownership (implemented)

`client/src/ConversationPanel.tsx` provides the required minimal list/create/open/rename/delete/send UI without Phase 7 layout work. Canonical detail is reloaded after acceptance/terminal transitions. Synchronous `sendingRef` and `unconfirmedRef` guards prevent double submission; definite pre-append errors restore the draft for explicit retry, while post-append `user-appended` and ambiguous outcomes block another send until explicit conversation reopening. There is no automatic retry, retry button, live tool execution, or canonical-tool prompt replay. `GenerationPanel.tsx` remains only for legacy Phase 2 tests.

### Legacy Phase 2 generation manager (retained for compatibility)

Phase 2 states: `pending → streaming → (completed | cancelled | failed | timed_out)`.
Phase 6 adds non-terminal `commitPending` and terminal `interrupted` created only by explicit crash-recovery mapping;
`deleted` is not a state. Phase 3 uses process-local in-memory acceptance whose
exactly-once guarantee ends at process crash; crash before terminal Markdown write
leaves the durable user unanswered with no assistant as an explicit INV-05/07
exception. Phase 6 acceptance is a durable initial checkpoint with
`initialOutcome: accepted` while still holding the conversation lock, before lock
release/`202`, and carries the full guarantee across restart. Initial 422, known
pre-acceptance failure with positive evidence of no accepted checkpoint, or crash
before acceptance creates no accepted generation checkpoint, WAL, retained cap
record/reservation, assistant/tool block, or generation SSE/terminal event. An atomic
temp file may await startup cleanup and is not acceptance evidence. Uncertain I/O exits without
live notification; startup determines whether an accepted artifact exists before
applying recovery or the no-artifact outcome. Any persisted user remains visible
as unanswered.

- Legacy only: `server/src/generations/generation-manager.ts` mints both ids at `POST`,
  validates the requested model against a fresh discovered list, re-checks the
  closed flag after discovery so shutdown cannot strand a pending id, and stores
  messages, content, reasoning, observers, and timers only in process memory.
- A single private `transition()` guard owns every state write. Pending can
  enter streaming; pending/streaming can enter one terminal state; every later
  transition returns false. Content/reasoning append callbacks require the
  streaming state, so late chunks after cancellation, completion, failure, or
  timeout are dropped. Cancel/complete races therefore have exactly one
  terminal transition and one terminal notification per observer.
- The provider is called only by the server. Its three-operation interface is
  `listModels`, `streamChat`, and `cancel`; the generation deadline and the
  native provider deadline both converge on the same guarded terminal path.
- `GET /:id` returns a field-by-field snapshot. `POST /:id/cancel` is
  idempotent. `GET /:id/stream` atomically captures a snapshot and registers an
  observer, then sends live deltas and the terminal snapshot. A reconnect always
  receives a fresh snapshot first; Phase 2 does not claim replay or
  `Last-Event-ID` gap recovery.
- Observer cleanup on response `close`, `error`, or request `aborted` only
  unregisters the observer and clears its heartbeat. It never calls cancel
  (INV-06), so disconnect/reload does not stop upstream work.
- **Implemented Phase 2 boundary:** terminal records currently have a TTL timer
  (default 3,600,000 ms) and a bounded in-memory record count. The existing
  manager also contains its original capacity fallback; that fallback is legacy
  behavior and must not be carried into the Phase 3/6 implementation.
- **Revision 10 phase ownership (Phase 3 implemented; Phase 6 remainder pending):** Phase 3 owns process-local
  in-memory acceptance/reservations, atomic Markdown writes, and independent
  in-memory terminal-only housekeeping, with an explicit crash exception to
  INV-05/INV-07. Phase 6 owns durable acceptance, `commitPending`, checkpoint+WAL
  recovery, stable replay/status-only terminal ids, `evictedAt` retention, and
  identity-confirmed reconciliation.
- **Revision 10 capacity target (Phase 3 in-memory behavior implemented; durable Phase 6 eviction pending):** lock order is conversation →
  process-wide cap queue → generation, with no reverse acquisition. Submissions
  use reversible in-memory reservations; accepted records plus reservations at
  cap return `409 GENERATION_CAPACITY` before user append, without selecting or
  modifying a victim. Independent housekeeping alone evicts terminal records by
  `(terminalAt, generationId UUID lexicographic ascending)` across all users;
  active work is never cancelled or evicted. Eviction is durable
  `evictedAt`/`evictionReason` tombstone → immediate in-memory 404 → WAL unlink
  first → checkpoint/tombstone unlink last → memory removal. Runtime known
  tombstone failure retains the readable, still-counted victim and retries later;
  every uncertain outcome exits. Any known or uncertain startup-sweep failure
  aborts before requests. Orphan WAL and missing required WAL evidence abort
  startup. `terminalAt` is an optional non-negative safe-integer Unix-epoch-ms field
  before terminal disposition/recovery and required afterward. Every accepted number
  is milliseconds; invalid type/value means non-number, negative, fractional, or
  unsafe integer, with no seconds detection. Expiry requires terminal state at the
  initial sweep, present `terminalAt`, and `startupNow >= terminalAt + retention`;
  accepted pending/streaming/commitPending records are never expiry-swept in that
  pass, even with an old timestamp. Recovery preserves or assigns `now` once, and
  expiry of a resulting terminal record is evaluated on a subsequent startup.
  Timer-backed settings (`PROVIDER_TIMEOUT_MS`, `GENERATION_TTL_MS`) remain subject
  to Node's 2,147,483,647 ms `setTimeout` boundary (`MAX_TIMER_MS` in
  `server/src/config.ts`, with matching constructor guards); the separate Phase 6
  retention name is owner-approved as `GENERATION_TTL_MS`.
- **Revision 10 durability target (Phase 3 canonical normalization implemented; WAL/checkpoint/recovery pending):** contracts §3.5's streaming
  pseudocode normalizes every body before emission/persistence; later content
  flushes pending breaks as internal and only terminal discards a trailing suffix.
  WAL uses exact ordered keys `v,generationId,eventId,kind,offset,length,payload,sha256,epoch`
  with Node 22 compact JSON+LF and deterministic serialized-byte bounds.
  Event/terminal ids are positive (>=1); 0 is only the initial high-water/no-event
  cursor sentinel and id 0 aborts recovery. Recovery
  distinguishes immutable WAL and latest finalized outcome/recoveryIntent evidence
  (`winningState`, `rootError`, disposition, frozen tool outcomes) from mutable
  checkpoint epoch/high-water/terminal notification metadata. Entry intent allows
  exactly one epoch-fenced preterminal disposition update; later payloads are
  recovery-immutable. Complete-group recovery consumes durable root error and aborts
  on missing payload or status/id/group/disposition hand-edit conflict. Canonical commits use Markdown rename → terminal checkpoint →
  immutable notification; accepted-generation no-write branches use terminal
  conflict checkpoint → notification under the exact `noWriteCause` validity table.
  Successful Canonical commits preserve root safe error codes; Unpersisted conflicts
  use only that table (`canonical_write_failed` => `INTERNAL`/`INTERNAL`). Recovery
  class 2 requires existing cause/mapped fields to match actual
  `malformed_parent`/`group_conflict` (malformed parent wins if both exist);
  wrong cause aborts without rewrite. Known
  pre-acceptance failures with positive evidence of no accepted checkpoint create no
  accepted artifact/event and uncertain I/O exits for startup determination; atomic
  temp files may await startup cleanup as non-evidence. Live winners are guaranteed
  through terminal enqueue in the surviving process; crash before enqueue maps
  canonical intent with no group to interrupted with rootError preserved, keeps
  no-write intent unappended, and preserves original outcome/rootError for complete
  post-rename groups. A fresh recoveryIntent checkpoint precedes every interrupted
  append so pre/post-rename crashes are idempotent. A read-only inventory/classification pass detects every abort before any evidence
  sweep/append/rewrite; non-swept records require full WAL/group validation, while
  corrupt WAL cannot block an otherwise valid sweep under the explicit orphan/missing
  WAL rules. Pass 2 uses strict first-match priority, resumes an existing
  recoveryIntent with no group, and maps still-active tools to interrupted with
  partial results before append. Deletion before terminal enqueue wins after outcome-schema validation,
  followed by disposable cleanup and 404 fallback; queues are process-local and no
  startup push is promised. Terminal events are status/metadata-only and cannot
  overwrite resync content. Every uncertain durability outcome exits for startup
  reconciliation. Applicable-phase model validation occurs before append and again at dispatch
  (the Phase 5 pair thereafter, never implemented early).
- **Revision 10 reconciliation target (Phase 6; not implemented):** Live/Canonical/
  Unpersisted-conflict snapshot variants remain explicit; actual `error.code` does
  not suppress canonical content, while non-null `persistenceConflict` is reserved
  for empty Unpersisted conflict content. `latestAttempt`/`lastSubmission` are
  conversation-level evidence, not attempt-identity proof. Automatic association
  requires authoritative ids from the same/previous `202` or definite error;
  otherwise explicit user confirmation is required. Complete canonical groups
  determine actual id/state after eviction, while the conversation response
  supplies content; ambiguous no-group cases are `unknown`. Reconciliation snapshots use conversation → cap queue → generation
  locks and never return tombstoned ids as resumable.
- Process shutdown explicitly closes the manager and aborts upstream requests;
  this is distinct from an SSE disconnect. No generation is written to `data/`
  in Phase 2.
- The production wiring lives in `createCompositionRoot()`
  (`server/src/composition.ts`): config → provider → manager → app. The entry
  point and `server/src/composition.test.ts` share this factory so tested
  wiring cannot drift from production wiring.

### Client state ownership (Phase 2 panel)

- `client/src/GenerationPanel.tsx` keeps an ownership epoch (`operationRef`).
  Every submit increments it and aborts the in-flight restore; every async
  continuation (restore, send, fatal-stream verification) verifies the epoch
  and the active id before any state or stream transition, so a stale response
  never overwrites newer client state. (Broader INV-23 work remains Phase 8.)
- Stream observation requires EventSource-instance ownership, not just a
  generation-id match: after a same-id Reconnect, the replaced source's events
  are rejected. A separate stream-operation epoch (`streamOperationRef`) is
  incremented on every connect/cancel/unmount and aborts any in-flight
  fatal-verification GET, so a stale verification cannot overwrite newer
  snapshots (including resurrecting STREAMING after CANCELLED). Cancel
  re-fences the epoch and aborts verification again immediately before
  applying a successful cancellation (the current source can emit CLOSED and
  start a new GET while the Cancel POST is in flight), and every terminal
  snapshot apply fences older work first. A Cancel 404 reuses the same
  missing-generation cleanup as a fatal-GET 404: active id, snapshot, stored
  id, and running/guard state are cleared with coherent copy.
- SSE errors are split by `EventSource.readyState`: `CONNECTING` is transient
  (the browser reconnects itself; observation only, never cancel) and `CLOSED`
  is fatal — the record is verified with `GET /:id`; in Phase 2 a 404 forgets
  the stored id and restores a usable composer state. **Phase 6 changes the
  eviction/unknown-id path:** the client discards the subscription and resyncs
  canonical conversation state by `assistantMessageId`, using the actual
  canonical content/status; a canonically complete assistant is never marked
  failed merely because its disposable generation was evicted. If no matching
  canonical block exists, the UI shows status unknown/reload rather than
  fabricating failure or auto-retrying. A non-404 verification failure shows
  an explicit "Stream closed. Generation status unknown" status rather than
  claiming the generation is streaming.
- Send outcomes are distinguished by authoritative persistence metadata, not
  HTTP status alone: definite pre-append rejection with
  `details.persistence: "none"` is "Not sent" with one-click retry; post-append
  422/known-500 with `details.persistence: "user-appended"` and `userMessageId`
  reloads that exact canonical user as unanswered and permits no automatic or
  one-click duplicate. A lost/ambiguous response is "Send unconfirmed": automatic
  association requires authoritative ids from the same/previous `202` or definite
  error response; otherwise the client guards submission, shows canonical state
  without merging the optimistic entry, and requires explicit user confirmation.
  `latestAttempt` and `lastSubmission` alone never prove identity across sessions.
  Once identity is established, a matching accepted checkpoint resumes; a complete
  canonical group supplies actual id/state even after eviction, with content from
  the conversation response; definite pre-acceptance evidence shows unanswered
  with error; and ambiguous no-group or malformed/conflict cases show `unknown`. **From Phase 6, acceptance is the
  durable initial checkpoint even when `202` is lost.** Initial `422` retains no
  generation/checkpoint/WAL/reservation or generation terminal event and no
  assistant/tool block. This is identity-confirmed reconciliation metadata, not a
  general idempotency system. Terminal events are status/metadata-only; canonical
  content with actual `error.code` is rendered with the safe error, while
  Unpersisted conflict has empty generation content and safe status-unknown
  presentation. Persisted user messages remain canonical history; oversized drafts
  are never auto-resent (contracts §§4–5; Phases 6/8).
- The composer stays editable while a generation runs — submission is guarded
  in `submit()` rather than by disabling the focused textarea, so Enter never
  drops focus (DESIGN §5: "can you type yet?"). Send/Cancel/Reconnect use
  `aria-disabled` with the same action guards instead of `disabled`, so
  keyboard focus is not dropped when their state changes. Initial restoring
  is distinct from no active generation; transient restore/model failures
  offer direct retry with model-specific copy; errors announce through the
  assertive live region and status through the polite one.

See contracts §4 and Phase 2/6 prompts.

---

## Authentication & Authorization

**Status**: Phase 4 account, session, CSRF, rate-limit, and owner-isolation behavior implemented locally. Admin UI/routes, email reset/verification, OAuth, non-auth rate limiting, and Phase 6 durable generation behavior remain unimplemented.

### Accounts and registration

- `server/src/auth/user-registry.ts` strictly validates canonical `user.json` records and derives `_system/users.index.json` from them. Usernames are 3–32 characters from `[a-z0-9_.-]`, normalized to lowercase, and unique case-insensitively under the static per-`DATA_DIR` registry lock. Initialization and creation share that lock; canonical scans and login-time index refresh/validation prevent a stale derived map from selecting the wrong account. The lock is process-local, not a multi-process deployment lock.
- `Argon2PasswordHasher` uses the maintained `argon2` package's explicit `argon2id` enum; no password cryptography is implemented locally. Passwords intentionally have only the specified 1–128-character bound and no extra composition rules. Public DTOs are rebuilt field-by-field and never contain `passwordHash`.
- `REGISTRATION_MODE=closed|open` defaults to `closed`. Open registration creates an active non-admin and deliberately does not authenticate implicitly. `scripts/user-create.ts` accepts only `--username`, `--admin`, and `--adopt-local-data`; its password comes only from a masked TTY prompt or stdin, never argv. Default creation mints a fresh UUID and leaves Phase 3 data untouched/unowned. Only explicit `--adopt-local-data` resolves `LOCAL_USER_ID` and adopts that existing directory without moving files.

### Sessions and privilege changes

- `server/src/auth/session-store.ts` creates random 256-bit base64url login tokens. Only their SHA-256 hashes name `_system/sessions/<hash>.json` records; raw login tokens are not stored. The independent raw CSRF secret is kept in the mode-`0600` disposable server-side record so session status can return the same synchronizer token. Cookies are HttpOnly, SameSite=Lax, Path=/, and Secure in production.
- Absolute and sliding idle expiry are checked on every authentication; expired/malformed disposable records are removed by periodic cleanup. Login revokes the presented previous token and creates a fresh token/CSRF pair, preventing fixation. Logout revokes the current server-side record. Own-password change requires the current password, revokes every old session, and issues one rotated replacement; an incorrect current password returns `403 FORBIDDEN`, while invalid sessions consistently return `401 UNAUTHENTICATED`.
- Every authenticated request reloads the canonical user. Missing/disabled users and non-promotion `userUpdatedAt` mismatches fail closed and revoke the presented session. A user→admin promotion instead rotates the session token on the next request: the old token is removed, the replacement records the fresh role/`updatedAt`, and the CSRF secret and absolute expiry are preserved so an in-flight state-changing request remains valid. Demotion, disable, and password changes still revoke every session, so privilege reduction takes effect immediately under INV-17.
- Disabling revokes sessions and awaits the existing Phase 4 in-memory guarded cancellation/completion barrier. The first guarded terminal outcome wins: cancellation-first emits one actual `cancelled` terminal, completion-first drains one `completed` terminal, the open SSE stream closes, subsequent requests return 401, and no `_system/generations` checkpoint/WAL artifacts are created. Conversation data is not deleted.

### CSRF, origin checks, and auth rate limits

- `AuthService.requireCsrf` compares the session-bound token with `X-CSRF-Token` using SHA-256 digests and `timingSafeEqual`. Every protected non-GET/HEAD/OPTIONS route requires it. Login/register instead require a matching `Origin` or `Sec-Fetch-Site: same-origin`; a cross-site Fetch Metadata value is rejected even if Origin is present. SSE observation remains GET/read-only.
- `server/src/auth/rate-limiter.ts` implements fixed in-memory windows: login 5/15 minutes per IP + normalized username, register 3/hour per IP, and password change 3/hour per user. Limits return `429 RATE_LIMITED` with integer `Retry-After` seconds; exact window expiry resets the count and periodic cleanup removes expired entries. State resets on restart and is not shared across processes. Phase 12 owns non-auth limits and the full strategy.

### Client and ownership boundary

`client/src/api/fetch.ts` is the single shared same-origin credentials/CSRF wrapper. `AuthProvider` exposes `unknown | authenticated | unauthenticated`; private UI stays unmounted until authenticated. Minimal login/open-registration/logout/change-password screens use the typed auth client, and protected 401 responses clear the session token and notify the provider once. Public login 401 does not clear an unrelated existing session notification.

`MultiUserConversationService` and `MultiUserGenerationService` are the production ownership boundaries. They require explicit server-derived `userId`, isolate equal resource UUIDs in different user directories, and record generation `ownerId`. Legacy single-user adapters are test-only explicit wiring; production composition always constructs the real auth services and fails closed if auth wiring is absent.

See contracts §6 and the Phase 4 prompt.

---

## Provider Architecture

**Status**: Phase 2's OpenAI-compatible adapter is retained; Phase 5 adds the shared provider registry, authoritative pair validation, discovery cache, capability evidence, and SSRF-guarded transport

- `server/src/providers/types.ts` keeps the minimal model-listing, chat-streaming,
  and cancellation operations, with only the Phase 5 optional discovered-capability
  and exact-body-counter adapters. `server/src/providers/llama-cpp.ts` uses the
  guarded Node HTTP/HTTPS transport, `Authorization: Bearer …` only on upstream
  requests, and the existing incremental SSE parser for OpenAI-compatible chunks.
- `LLAMA_BASE_URL` is optional so health-only development and verification can
  boot. When set, `server/src/config.ts` validates HTTP(S), rejects embedded
  credentials/query/fragment, and resolves `LLAMA_API_KEY`,
  `PROVIDER_TIMEOUT_MS`, `DEFAULT_CONTEXT_TOKENS`, and `MAX_OUTPUT_TOKENS`.
  The API key is never included in DTOs, errors, or default logs.
- Model ids and optional positive context lengths are validated and copied into
  explicit DTOs. Every generation revalidates its required model against the
  discovered list; unknown ids produce `MODEL_NOT_FOUND` before chat starts.
- Content and `reasoning_content` deltas take separate callbacks and remain
  separate in state, SSE events, snapshots, and the UI. Usage/timings-only
  metadata chunks (no `choices`, or empty `choices` with `usage`/`timings`)
  are accepted before the terminal chunk and never forwarded as message
  content. Reading stops at the terminal chunk (`finish_reason`) or `[DONE]`:
  the terminal chunk's own delta is delivered, and anything after it —
  including metadata and late deltas — is never read, so late chunks cannot
  alter content and a server that holds the stream open after finishing
  cannot turn a clean finish into a timeout. `[DONE]` without any
  `finish_reason` also completes cleanly. Malformed JSON, invalid chunk
  shapes/content types, upstream HTTP errors, network failures, and deadlines
  normalize to safe provider categories without upstream bodies; exceptional
  exits cancel the upstream reader and abort the request while preserving the
  original error category. The deadline stays active through body
  consumption: a timeout while reading the `/v1/models` body maps to
  `PROVIDER_TIMEOUT` (504), not `PROVIDER_ERROR`. `/v1/models` JSON reads and
  SSE event buffers are byte-bounded. Bounds apply incrementally and are
  accounted in UTF-8 wire bytes (not UTF-16 code units), with each line's
  exact terminator length included: CRLF counts 2 terminator bytes, LF counts
  1, and an unterminated EOF line counts 0 (no phantom newline byte). Complete
  events are
  parsed first, every complete line — comments, `event:`/`id:`/`retry:`/
  unknown fields, and blank separators included — counts toward the per-batch
  bound before it is handled or discarded, and the byte cap applies only to
  the unparsed leftover. A single coalesced read whose valid terminal event is
  followed by oversized late lines is honored (every later byte is ignored,
  the only exemption) instead of being rejected before the terminal event is
  seen; an earlier oversized complete line or event is never retroactively
  cleaned by a later terminal, oversized individual data events still fail via
  the per-event data bound, and unbounded leftovers still fail safely.
- `scripts/probe-provider.ts` is gated on `LLAMA_BASE_URL` and writes only
  sanitized shapes/status/metadata to `docs/provider-notes.md`. Every note
  status is derived from actual sub-probes: closed ports, empty 200 streams,
  and partial streams (timeout, buffer bound, or EOF without a terminal
  chunk/`[DONE]`) yield **UNVERIFIED**, never guessed "verified" notes;
  stream behavior rows are verified only for cleanly completed streams, JSON
  probes require a successfully read payload, and request deadlines stay
  active through body consumption. Mirroring the provider, the probe stops
  consumption and cancels its reader immediately after the terminal chunk —
  including when later lines share the same network buffer — so a held-open
  response cannot turn an observed finish into a timeout. Like the provider,
  the probe parses complete events incrementally, accounts every complete line
  (including comments and other non-data fields) toward its per-batch bound
  before discarding it, applies its byte cap only to the unparsed leftover,
  and counts everything in UTF-8 wire bytes with exact terminator lengths
  (CRLF 2, LF 1, unterminated EOF 0) in both complete-line and data-payload
  accounting, so a coalesced read whose
  terminal event is followed by oversized late lines is honored. HTTP error
  responses keep every principal streaming row **UNVERIFIED** (single-model
  and multi-model alike) and are recorded in a separate explicit
  verified-negative register row. Endpoint availability is never guessed:
  `/props` context discovery is verified only for HTTP success with a
  positive-integer `n_ctx` (matching the provider contract; zero, negative,
  and fractional values are negative evidence only), and tokenize availability
  only for HTTP success with the expected
  object-with-`tokens`-array shape; 404/other negative responses are recorded
  as explicit negative evidence with the row left **UNVERIFIED**, and
  wrong-shape or over-bound bodies also stay **UNVERIFIED**. At most four discovered models are probed
  under one aggregate phase deadline (bounding sequential work and retained
  results); the principal rows aggregate every probed model's
  chunk/finish/usage/reasoning evidence rather than collapsing to the first
  model, aggregate finish requires affirmative `finish_reason` evidence from
  every probed model, partial models do not count as exercised, and unprobed
  models are named in the notes and force every aggregate row **UNVERIFIED** —
  never silently omitted. Anything unobserved stays
  **UNVERIFIED**. All upstream-derived note fields (including `finish_reason`)
  are sanitized (control characters removed, length bounded, HTML entities
  and Markdown/table metacharacters escaped); distinct finish reasons, listed
  models, and total detail length are capped with truncation reporting; and
  all probe reads are byte-bounded. With no live endpoint configured, every
  live observation is **UNVERIFIED**. The deterministic in-process HTTP
  fixture is explicitly test-double evidence, not proof of live chunk,
  reasoning, context, tokenize, auth, or router
  behavior. Phase 3 uses the conservative documented fallback rather than
  guessing: live llama.cpp behavior and request-level counting remain UNVERIFIED.
- Model identity is the opaque pair `(providerId, modelId)`; model ids are never
  parsed or used as provider configuration. Phase 5 fills the existing v1
  assistant `provider`/`model` attributes without changing canonical Markdown.

### Phase 5 registry, discovery, capability, and SSRF enforcement (implemented)

- **Configuration** — `server/src/providers/provider-config.ts` validates each
  entry independently (`id`, `name`, `kind: "openai-compatible"`, `baseUrl`,
  optional `apiKey`, `timeoutMs`, `capabilities`, optional `contextTokens`).
  The canonical file is an array; `{ "providers": [...] }` is also accepted.
  Invalid/duplicate/endpoint-rejected entries are disabled and logged without
  secrets or startup failure. Existing files, including empty or malformed
  files, never fall back to environment configuration. Editing requires restart
  until Phase 9; removal never rewrites conversations.
- **Discovery and validation** — `server/src/providers/registry.ts` owns one
  cache per provider with `PROVIDER_DISCOVERY_TTL_MS` (default 30,000 ms), fresh
  hits, stale-while-revalidate, deduplicated manual refresh, and last-good
  replacement only after complete valid success. Every failed refresh marks the
  list stale even if the old TTL remains fresh. Never-successful providers are
  `unavailable` with `models: []`; a successful empty list remains `ready`.
  Validation performs an authoritative lookup and exactly one refresh on a miss;
  stale data is not accepted after failed revalidation. Discovery body deadlines
  map to `PROVIDER_TIMEOUT` (504), while malformed shapes, redirects, and applicable
  upstream/protocol failures map to `PROVIDER_ERROR` (502).
- **Capability and budget evidence** — `server/src/providers/capabilities.ts`
  records `config`, `discovery`, `default`, `verified-exact-body`, or `fallback`
  sources. Verified discovery is required before discovered capabilities are
  used; absent/false tools are unsupported, and historical tool blocks are
  always skipped. Request counting requires all three of explicit config
  `requestTokenCount: true`, an exact-body adapter method, and verified Phase 5
  evidence. Generic tokenize/probe evidence never qualifies. Missing/false/
  unknown/UNVERIFIED evidence, a missing adapter, exceptions, and invalid counter
  results all use exactly `ceil(UTF8ByteLength(exactSerializedRequestBody) / 3)`.
  Schema-valid explicit config `contextTokens` is config-verified; discovered
  context requires verified discovery evidence; everything else uses
  `DEFAULT_CONTEXT_TOKENS`. `server/src/generations/prompt.ts` and the dispatch
  recheck count the complete exact serialized body, including provider fields.
- **SSRF (INV-19)** — `server/src/providers/ssrf.ts` and `guarded-fetch.ts`
  allow only HTTP(S), reject URL credentials/fragments (and retain the existing
  no-query base-URL rule), normalize the validated URL, and enforce
  `ALLOW_PRIVATE_PROVIDER_HOSTS` (default `true`) plus optional comma-separated
  `PROVIDER_HOST_ALLOWLIST`. Link-local, cloud metadata, unspecified, multicast,
  reserved, mapped-IP, and transition-embedded prohibited addresses are blocked;
  disabling private hosts also blocks loopback/RFC1918/unique-local/CGNAT.
  Config load/edit performs synchronous URL/literal policy checks. Every request
  resolves DNS again, checks every answer, and opens a new connection pinned to
  one checked address (`agent: false` prevents cross-pin reuse). Redirects are
  refused, never followed. Safe endpoint errors survive the legacy adapter
  instead of being flattened into generic network failures.
- **Conversations and client** — accepted records store the validated adapter
  and pair, so cancellation/timeout uses the correct provider and A→B history
  contains only canonical user/assistant bodies. Historical tool content and
  old provider attributes are never replayed. The active conversation selector
  groups by provider, displays stale/unavailable/disabled states, encodes the
  pair as a JSON tuple for opaque ids, and allows mid-conversation switching.
  The retained Phase 2 panel and flat API remain compatibility surfaces only.
- **Named coverage** — INV-18: `provider-pair-generation.test.ts`,
  `provider-generation-policy.test.ts`, `registry.test.ts`, and
  `provider-models.test.ts` cover valid/unknown/cross pairs, A→B continuity,
  cap/append ordering and precedence, post-`202` invalidation, partial output,
  counting/context evidence, and removal preservation. INV-19:
  `ssrf.test.ts`, `guarded-fetch.test.ts`, `provider-config.test.ts`, and
  `provider-discovery-http.test.ts` cover every URL/host category, real DNS
  pinning/rebinding resistance, every-answer checks, redirect refusal, private
  denial, and exact error mapping. `scripts/verify-providers.ts` exercises real
  auth, two HTTP providers, discovery/stale refresh, A→B generation, and SSRF
  flows while the existing `scripts/verify-auth.ts` gate remains unchanged.

See the Phase 5 prompt and `docs/provider-notes.md`. Live llama.cpp capabilities
and request-level counting remain **UNVERIFIED**; deterministic second-provider
fixtures are test-double evidence only.

---

## Security

**Status**: Phases 1–5 security boundaries implemented, including provider SSRF policy; comprehensive hardening and non-auth rate limiting remain Phase 12

Phases 1–5 keep provider credentials and raw upstream payloads on the server,
use explicit browser DTOs and fixed safe errors, validate request bodies and
provider/model pairs, centralize UUID-only paths, never treat an SSE observer as
generation ownership, and enforce fail-closed canonical deletion. Phase 5 adds
request-time DNS/address validation, checked-address connection pinning, private
host/allowlist policy, and redirect refusal. Phase 4 adds Argon2id accounts,
hashed server-side session tokens, secure cookie flags, absolute/idle expiry,
login/password rotation, logout, current-password verification, immediate
role/disable revocation, canonical user reload on every authenticated request,
session-only identity, owner-scoped storage/services with cross-user 404,
synchronizer CSRF plus login/register origin checks, and basic in-memory auth
rate limits with `Retry-After`.

The actual route-inventory tests enumerate every protected route and mutation;
secret-leak tests cover responses and logs; real HTTP/SSE tests cover disable
versus completion/cancellation races. Auth rate-limit state is fixed-window and
process-local, so it resets on restart and is not a distributed defense. SSRF
behavior is covered by the named Phase 5 unit and real HTTP flows; admin
authorization, durable generation recovery, CSP, and the rest of the Phase 12
checklist are not claimed yet. Live llama.cpp behavior remains UNVERIFIED.

See Phase 12 prompt for the complete security checklist.

---

## Invariant Register

Each invariant is enforced in code and covered by at least one test. Tests name the invariant id in their title.

| ID     | Invariant                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Phase                    | Enforcement                                                                                                                                                                                                                    | Test File(s)                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| INV-01 | Canonical error contract; unhandled → INTERNAL                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 1                        | `shared/src/errors.ts`, `server/src/middleware/error-handler.ts`, `server/src/middleware/not-found.ts`, `server/src/errors/app-error.ts`                                                                                       | `server/src/middleware/error-handler.test.ts`, `server/src/app.test.ts`, `shared/src/errors.test.ts`                                                                                                                                                                                                                                                                                                                                                                     |
| INV-02 | Request schema validation; unknown fields rejected                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 1                        | `server/src/validation.ts`, strict legacy/persistent generation schemas, `server/src/routes/conversations.ts`, and persistent body-parser error metadata                                                                       | `server/src/validation.test.ts`, `server/src/routes/generations.test.ts`, `server/src/routes/persistent-generations.test.ts`, `server/src/routes/conversations.test.ts`                                                                                                                                                                                                                                                                                                  |
| INV-03 | Explicit DTOs; no secrets in responses                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 1                        | `shared/src/health.ts`, `errors.ts`, `generation.ts`, `conversation.ts`, `conversation-guards.ts`, and explicit route builders                                                                                                 | `server/src/routes/health.test.ts`, `server/src/routes/generations.test.ts`, `server/src/routes/persistent-generations.test.ts`, `server/src/routes/conversations.test.ts`, shared DTO tests, `scripts/verify-persistence.ts`                                                                                                                                                                                                                                            |
| INV-04 | Provider credentials and raw payloads never reach browser                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 2                        | `server/src/providers/llama-cpp.ts`, `errors.ts`, `shared/src/generation.ts`, explicit generation routes                                                                                                                       | `server/src/providers/llama-cpp.test.ts`, `server/src/routes/generations.test.ts`, `shared/src/generation.test.ts`, `scripts/verify-generation.ts`                                                                                                                                                                                                                                                                                                                       |
| INV-05 | While the accepting process survives, an accepted generation (Phase 2/3 in-memory acceptance) reaches exactly one terminal state after canonical disposition; Phase 6 durable acceptance carries that guarantee through restart recovery under an explicit crash mapping: a live commitPending winner is guaranteed through terminal enqueue in the surviving process, crash before enqueue maps canonical intent with no complete group to interrupted with root error preserved and no-write intent to its exact no-write disposition, and a complete post-rename group preserves original outcome/root error. A Phase 3 crash before terminal Markdown write is an explicit exception leaving the durable user unanswered with no assistant. commitPending (from Phase 6) is non-terminal, and unaccepted submissions create no generation or assistant block                                                                                                                                                                                                                                                       | 2–3 (durability from 6)  | Legacy `transition()` plus Phase 3 `PersistentGenerationManager` process-local acceptance/terminal barrier; Phase 6 durable recovery pending                                                                                   | `server/src/generations/generation-manager.test.ts`, `server/src/generations/persistent-generation-manager.test.ts` (surviving-process, lost-202, deletion, and crash-exception cases); Phase 6 tests pending                                                                                                                                                                                                                                                            |
| INV-06 | SSE disconnect never cancels generation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 2–3                      | `server/src/routes/generations.ts` observer-only close cleanup for both managers; persistent manager owns cancellation separately                                                                                              | `server/src/generations/generation-manager.test.ts`, `server/src/generations/persistent-generation-manager.test.ts`, `server/src/routes/generations.test.ts`, `server/src/routes/persistent-generations.test.ts`, `scripts/verify-generation.ts`, `scripts/verify-persistence.ts`                                                                                                                                                                                        |
| INV-07 | For every Phase 6 durable-accepted generation with a valid writable parent, the assistant message is written to canonical storage exactly once whether or not `202` arrives, including recovery; a complete post-rename group preserves original outcome/root error, crash before terminal enqueue maps canonical intent with no complete group to interrupted with root error preserved and no-write intent to its exact no-write disposition, and deletion before terminal enqueue wins after outcome-schema validation with 404 fallback. Phase 3 in-memory acceptance has the same guarantee only while that process survives; crash before terminal Markdown write is the explicit exception with durable user unanswered and no assistant. Unaccepted, deletion-before-enqueue, and malformed/conflict/I/O-quarantine cases follow their explicit no-write dispositions, and accepted nondeleted nonterminal records reach recovery before any subsequent terminal-record expiry                                                                                                                                 | 3 (durability from 6)    | `server/src/generations/persistent-generation-manager.ts` terminal freeze/barrier and `server/src/storage/conversation-storage.ts` atomic `appendTerminalLocked()` group write; Phase 6 durable barrier/recovery pending       | `server/src/generations/persistent-generation-manager.test.ts`, `server/src/generations/prompt.test.ts`, `server/src/storage/conversation-storage.test.ts`, `scripts/verify-persistence.ts`                                                                                                                                                                                                                                                                              |
| INV-08 | User message durable before 202                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 3                        | `PersistentGenerationManager.startConversation()` → `appendUserMessageLocked()` → `atomicWriteFile()` before reservation conversion, acceptance callback, or `202`                                                             | `server/src/generations/persistent-generation-manager.test.ts`, `server/src/routes/persistent-generations.test.ts`, `server/src/storage/conversation-storage.test.ts`, `client/src/ConversationPanel.test.tsx`                                                                                                                                                                                                                                                           |
| INV-09 | formatVersion: 1 round-trips exactly                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 3                        | `shared/src/conversation-format.ts` strict parser, pure serializer, streaming normalizer, legacy attribute handling, and owner-approved CR stuffing                                                                            | `shared/src/conversation-format.test.ts` (57 example/grammar/normalization/property tests, including 2,341 exhaustive valid models); independent 8,734-model exhaustive run also passed                                                                                                                                                                                                                                                                                  |
| INV-10 | Malformed conversations never modified                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 3                        | `ConversationStorage.readResultLocked()` / `readLocked()` mutation gates, byte-preserving malformed classification, fail-closed deletion marks, and malformed index entries                                                    | `server/src/storage/conversation-storage.test.ts`, `server/src/routes/conversations.test.ts`, `scripts/verify-persistence.ts`                                                                                                                                                                                                                                                                                                                                            |
| INV-11 | Index is derived: deleting it loses nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 3                        | `server/src/conversations/conversation-index.ts` dirty revision queue, atomic derived replacement, canonical rebuild, and `scripts/rebuild-index.ts` / `npm run index:rebuild`                                                 | `server/src/routes/conversations.test.ts`, `scripts/verify-persistence.ts`                                                                                                                                                                                                                                                                                                                                                                                               |
| INV-12 | No request-controlled paths; all inside DATA_DIR                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | 3                        | `server/src/storage/paths.ts` canonical-UUID validation and `assertInside()` before every filesystem operation; atomic/path users share this module                                                                            | `server/src/storage/conversation-storage.test.ts` (central safe paths), `server/src/routes/conversations.test.ts` (invalid route ids)                                                                                                                                                                                                                                                                                                                                    |
| INV-13 | At most one non-terminal generation per conversation; from Phase 6, commitPending is included in the non-terminal set                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 3 (commitPending from 6) | `PersistentGenerationManager` coordinated active checks, reversible reservations, conversation → cap queue admission, terminal barrier, and independent terminal-only housekeeping                                             | `server/src/generations/persistent-generation-manager.test.ts` (shared/two-user, cap revalidation, full submission, cancellation/dispatch, timestamp, and housekeeping cases)                                                                                                                                                                                                                                                                                            |
| INV-14 | Identity from server-side state only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 3                        | Phase 4 `AuthService.authenticateRequest()` / `req.auth`, required-userId production façades, and adoption-only `resolveLocalUserId()`; no request-derived identity or production `LOCAL_USER_ID` path                         | `server/src/routes/authz.test.ts` (actual route inventory, spoofed identity, source check), `server/src/auth/user-registry.test.ts` (canonical usernames and CLI adoption/default), `server/src/composition.test.ts`, `server/src/config.test.ts`                                                                                                                                                                                                                        |
| INV-15 | Cross-user access → 404                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 4                        | `MultiUserConversationService` / `MultiUserGenerationService` required-userId ownership boundaries, owner-recorded generations, and owner-checked routes                                                                       | `server/src/routes/authz.test.ts` (read/write/delete/submit/observe/snapshot/cancel), `server/src/generations/multiuser-generation-service.test.ts` (equal-UUID isolation and owner recording), `server/src/auth/user-registry.test.ts` and `server/src/routes/auth.test.ts` (concurrent case-insensitive uniqueness), `scripts/verify-auth.ts`                                                                                                                          |
| INV-16 | CSRF token on state-changing routes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 4                        | `AuthService.requireCsrf()` plus `requireSameOrigin()` on login/register; direct guards on every enumerated protected mutation; shared client `apiFetch()` attaches `X-CSRF-Token`                                             | `server/src/routes/authz.test.ts` (enumerated missing/invalid CSRF), `server/src/routes/auth.test.ts` (origin/CSRF failures), `client/src/api/fetch.test.ts`, `client/src/AuthFlow.test.tsx`, `scripts/verify-auth.ts`                                                                                                                                                                                                                                                   |
| INV-17 | Privilege reduction revokes sessions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 4                        | Canonical user reload + `userUpdatedAt` fencing, registry privilege hook, session revocation/rotation/expiry, and disable cancellation/completion arbitration                                                                  | `server/src/routes/auth.test.ts` (fixation, promotion/demotion/disable, password, logout), `server/src/auth/session-store.test.ts` (absolute/idle expiry, revocation, cleanup, cookie/token hashing), `server/src/routes/disable-flow.test.ts` and `server/src/generations/multiuser-generation-service.test.ts` (both terminal orderings, exactly once, no durable artifacts), `client/src/api/fetch.test.ts`, `client/src/AuthFlow.test.tsx`, `scripts/verify-auth.ts` |
| INV-18 | Only server-validated `(providerId, modelId)` pairs are ever sent to a provider                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 5                        | `ProviderRegistry.validatePair()` plus `PersistentGenerationManager` pre-cap/reservation/append validation, one miss refresh, cap error precedence, record-scoped adapter selection, and conversation-locked dispatch recheck  | `server/src/generations/provider-pair-generation.test.ts`, `provider-generation-policy.test.ts`, `server/src/providers/registry.test.ts`, `server/src/routes/provider-models.test.ts`, `scripts/verify-providers.ts`                                                                                                                                                                                                                                                     |
| INV-19 | Every provider endpoint passes SSRF validation on every create/edit and at request time                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 5                        | `provider-config.ts` load/edit checks; `ssrf.ts` URL/host/IP policy and every-answer DNS validation; `guarded-fetch.ts` checked-address pinning, fresh sockets, and redirect refusal; normalized safe errors in `llama-cpp.ts` | `server/src/providers/ssrf.test.ts`, `guarded-fetch.test.ts`, `provider-config.test.ts`, `provider-discovery-http.test.ts`, `scripts/verify-providers.ts`                                                                                                                                                                                                                                                                                                                |
| INV-20 | SSE replay never silently skips events; stale/unknown/gapped ids trigger full resync, every post-restart id resyncs, terminal delivery is exactly once per attach, and evicted/unknown records use canonical-conversation resync after 404                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | 6                        | Pending — Phase 6 stable ids, WAL/high-water/skip ranges, atomic queue capture, snapshot and status-only terminal DTOs                                                                                                         | Pending — replay/gap/restart/terminal-marker/eviction tests plus TTL/cap 404 canonical-resync unit and browser tests                                                                                                                                                                                                                                                                                                                                                     |
| INV-21 | After a successful recovery restart, no generation remains non-terminal; for valid recoverable parents, every emitted canonical-model parent content/reasoning UTF-8 byte and every admitted canonical-model tool result checkpointed before model return is persisted exactly once from checkpoint+WAL or canonical commit; strict first-match recovery classes write recoveryIntent before interrupted append so pre/post-rename crashes are idempotent, still-active tools map to interrupted with partial results while terminal tool results are preserved, and complete groups reconstruct outcome/root error from durable outcome/recoveryIntent without overwriting immutable evidence; terminal no-write conflicts and malformed/conflict parents stay byte-identical and unappended, deleted/evicted/terminal-expired records are swept only after required outcome-schema validation with deletion before terminal enqueue using 404 fallback, accepted nondeleted nonterminal records reach recovery before subsequent terminal-record expiry, and any recovery I/O failure aborts startup before requests | 6                        | Pending — Phase 6 canonical normalization/serialization, immutable WAL/outcome evidence, mutable checkpoint metadata, and record-class recovery                                                                                | Pending — normalization/exact-WAL-byte, no-write validity, repeated-restart, artifact/expiry, and crash-order tests                                                                                                                                                                                                                                                                                                                                                      |
| INV-22 | Rendered Markdown never executes script/HTML                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 7                        | Pending                                                                                                                                                                                                                        | Pending                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| INV-23 | A stale response or unproven attempt association never overwrites newer client state                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 8                        | Pending — Phase 8 request ownership, authoritative attempt identity, and explicit-confirmation reconciliation                                                                                                                  | Pending — stale-response, two-session/newer-attempt, eviction-race, and generation-404 reconciliation tests                                                                                                                                                                                                                                                                                                                                                              |
| INV-24 | Admin auth enforced server-side                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 9                        | Pending                                                                                                                                                                                                                        | Pending                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| INV-25 | Secrets are write-only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 9                        | Pending                                                                                                                                                                                                                        | Pending                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| INV-26 | Always at least one active admin                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | 9                        | Pending                                                                                                                                                                                                                        | Pending                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| INV-27 | Attachment bytes never served as executable                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 11                       | Pending                                                                                                                                                                                                                        | Pending                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| INV-28 | Attachment paths never derive from filename                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 11                       | Pending                                                                                                                                                                                                                        | Pending                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| INV-29 | Auth endpoints are rate-limited                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 4                        | `server/src/auth/rate-limiter.ts` fixed in-memory windows: login 5/15 min per IP+username, register 3/hour per IP, password 3/hour per user; `429 RATE_LIMITED`, `Retry-After`, periodic cleanup                               | `server/src/routes/auth.test.ts` (`INV-29: login limits IP+username attempts, returns Retry-After, and resets`; `INV-29: register limits per IP and periodic cleanup resets the window`; `INV-29: password change limits per user and resets after one hour`)                                                                                                                                                                                                            |
| INV-30 | Focus is managed on route/overlay changes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 7                        | Pending                                                                                                                                                                                                                        | Pending                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| INV-31 | Reduced motion fully stops non-essential animation; Phase 6 streaming and Phase 7 UI honor `prefers-reduced-motion: reduce`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 6–7                      | Pending — Phase 6 streaming and Phase 7 reduced-motion implementation                                                                                                                                                          | Pending — Phase 6 streaming and Phase 7 reduced-motion unit/browser tests                                                                                                                                                                                                                                                                                                                                                                                                |

---

## Phase Reports

Phase reports are delivered at the end of each phase and stored in the git history. See contracts §10 for the report format.

### Phase 1 — Foundation (complete)

- React 19 + Vite client, Node 22 + Express 5 server, `shared/` with the
  `@shared/*` alias working in Vite, the server build (esbuild), and Vitest.
- Validated configuration, canonical error contract (INV-01), strict request
  validation (INV-02), explicit DTOs (INV-03), structured redacting logs.
- `GET /api/health` + health UI (loading/error/result) with Vite dev proxy.
- Tooling: all required scripts, Vitest + Supertest + jsdom suites,
  `scripts/verify.mjs` (real-server smoke test), CI workflow, CodeQL,
  Dependabot, `npm audit` gate.
- All quality gates passed; `phase-1` tag created. Full report in the phase
  commit history and session transcript.

### Phase 2 — llama.cpp chat and SSE observation (complete)

- Added the minimal three-operation provider interface and native
  OpenAI-compatible llama.cpp adapter, validated optional provider settings,
  model discovery/validation, normalized safe errors, and separate reasoning.
- Added server-minted in-memory generations with one guarded terminal
  transition, cancellation/deadline handling, bounded TTL/cap cleanup, snapshot
  and cancel routes, and snapshot-first SSE observation with ids/heartbeats.
  Disconnect cleanup never cancels; reconnect receives current state then live
  events. No persistence, replay, auth, conversations, or multi-provider work
  was started.
- Added the minimal accessible model/composer/stream/reasoning/cancel/status
  UI, deterministic in-process HTTP provider fixtures, real HTTP/SSE tests, and
  `scripts/verify-generation.ts`. Existing production and identity-verified
  Windows dev-smoke cleanup remains intact.
- Built-client Chromium verification used preinstalled external Python
  Playwright, not a project dependency: generation, streaming, separate
  reasoning, reload, forced browser-socket disconnect, manual reconnect,
  completion, keyboard send, and cancel with late provider release passed.
  Public snapshots confirmed the generation survived reload/disconnect. No page
  errors occurred; the only console error was the expected incomplete-chunk
  error from the intentional socket drop. The screenshot was reviewed and all
  temporary fixtures/artifacts were removed; fixture processes stopped and
  ports closed. Screen-reader/other AT behavior remains UNVERIFIED.
- INV-04 → provider/route/shared DTO tests and real verification; INV-05 →
  deterministic cancel/complete and late-chunk tests plus HTTP cancel
  verification; INV-06 → observer-removal and real disconnect/reconnect tests.
- No live `LLAMA_BASE_URL` was available. `docs/provider-notes.md` marks every
  live shape/auth/reasoning/context/tokenize/error/router item **UNVERIFIED**;
  only explicitly labeled deterministic fixture behavior is verified.
- Workflow deviation: this phase is saved as local commits on `phase-2` only.
  The coordinator independently reviews the saved result and holds creation of
  the `phase-2` tag and any push; this session does not tag, push, merge, or
  update `main`, and preserves `phase-1` at `c79e951`.

### Phase 3 — Persistent conversations (complete locally)

- Small local commits cover the strict v1 parser/serializer, durable storage and locking, derived index/conversations API, owner-approved CR/timestamp clarifications, and final generation/UI integration. Exact hashes and the required final commit message are recorded in git history and the phase report; no push, merge, or tag was performed by the implementation agent.
- Implemented canonical Markdown CRUD, strict DTOs/schemas, configured `LOCAL_USER_ID`, atomic durable writes, startup cleanup/inventory, per-conversation locking, fail-closed deletion and sidecar reads, a rebuildable derived index, exact server-side initial prompts, process-local acceptance/reservations/housekeeping, and the minimal conversation UI. Legacy Phase 2 code remains only for direct compatibility tests.
- Verification consists of `format:check`, `lint`, `typecheck`, `test`, `build`, `verify` (including real generation and persistence flows), a direct `npm run index:rebuild` smoke test, and ten complete `npm test` runs for flakiness. The format suite includes 2,341 permanent exhaustive valid models and the separate independent 8,734-model CR run passed with zero failures. Exact final counts and evidence are included in the phase report.
- Remaining limits are explicit above and in `README.md`: single-process only, Windows directory-`fsync` caveat, process-local acceptance/cap state with the crash-before-terminal-write exception, no Phase 6 durable recovery, no live tool execution/settings writes, UNVERIFIED live llama.cpp behavior.

### Post-phase review bugfix addendum

- The health UI keeps polite status and assertive alert containers mounted
  while only their content changes. Network, HTTP, and malformed-response
  failures have distinct, safe recovery copy. `shared/src/health.ts` now also
  validates unknown JSON values before they reach `ready`: exactly `status`
  and `version`, `status: "ok"`, and a string version are required.
- At `c79e951`, `dev:server` changed from `tsx watch` to
  `node --watch --import tsx`. That commit's record reports manual Windows
  verification in direct and `concurrently` contexts, including proxy and
  reload behavior. The new automated check has a narrower, explicit scope.
- `npm run verify` now runs the production smoke and
  `scripts/verify-dev-server.mjs`. The latter reads the package command, fails
  closed unless it is a simple direct `node ...` form, and spawns
  `process.execPath` with saved arguments and `shell: false`. It uses a temporary
  `DATA_DIR`, `PORT=0`, structured-log discovery, deadlines, captured output,
  and an exact health DTO/version assertion.
- CI runs all gates on `ubuntu-latest` and `windows-latest` with a 20-minute
  timeout. POSIX smoke cleanup uses a detached process group with SIGTERM and
  SIGKILL escalation. Windows captures a creation window around the actual
  spawn and, before adopting any root or descendant, requires the expected
  parent PID (`process.pid`), executable name and full normalized argv derived
  from `process.execPath` plus saved args, and creation ticks inside that
  window. First-capture absence, reuse, or ambiguity permits no kills and
  preserves `DATA_DIR`. Later captures revalidate the established root before
  tree termination. Once it exits, the descendant set is frozen: only previously
  verified exact identities may be individually terminated after fresh checks;
  replacement roots and new or reused descendants are never adopted. Cleanup
  has one absolute deadline, and a second listening generation fails as out of
  scope.
- The dev smoke proves direct startup and HTTP serving only. It does **not**
  prove `concurrently`, Vite proxy interaction, or watch reload. Snapshot and
  taskkill remain non-atomic, so spawn validation cannot eliminate the
  capture-to-kill TOCTOU window. New descendants appearing after root exit are
  not adopted or killed and may escape detection, especially if non-listening.
  Port checks never select a kill target; a surviving HTTP listener fails the
  check. If the root cannot be positively identified, cleanup fails closed
  without tree taskkill and preserves `DATA_DIR`, leaving any unidentified
  process for manual owner cleanup rather than risking an unrelated kill.
  CIM/taskkill preflight failure aborts before spawn. Real POSIX-signal behavior
  is asserted only on POSIX, not Windows, and real screen-reader behavior
  remains unverified.

### Phase 2 independent-review bugfix addendum (bugfix/phase-2-review)

- **Generation manager (historical Phase 2 behavior, superseded by the
  revision 10 target above)**: cap pressure now evicts the oldest terminal record
  first and cancels active work only when every candidate is active (mixed
  active/terminal cap test added); timer limits are rejected above Node's
  `setTimeout` boundary with boundary tests; retention-timer eviction is
  covered with fake timers.
- **Provider**: reading stops at the terminal chunk so late chunks cannot
  alter content and a held-open stream cannot turn a clean finish into a
  timeout; exceptional exits (malformed JSON/shape/size cap) cancel the
  upstream reader and abort the request while preserving the safe error
  category (held-open fixtures prove upstream closure); `/v1/models` reads are
  byte-bounded.
- **Validation**: `rejectUnparsedBody()` rejects supplied-but-unparsed bodies
  (text/plain) while preserving legitimately empty cancel requests; tests
  cover text/plain, top-level unknown fields, and invalid cancel bodies.
- **Probe**: note statuses derive from actual sub-probes and `sawChunk`;
  every discovered model is exercised with sanitized per-model observations;
  all upstream-derived note fields are sanitized and all reads bounded;
  fixture tests cover closed port, empty 200 SSE, multiple models, malicious
  finish reasons, oversized bodies, and endless streams.
- **Verification**: `createCompositionRoot()` is the single wiring path and
  has a configured composition-root test; `verify:generation` gates provider
  chunks on the observed initial snapshot, waits for partial content before
  cancel, and reads streams through EOF before counting terminals.
- **Client**: ownership epoch invalidates late restores on submit; fatal
  (CLOSED) vs transient SSE errors are distinguished with record verification
  and missing-record recovery; failed sends are marked not-sent, excluded from
  history, and retried explicitly; restoring/model-failure UX distinguishes
  states, offers direct retry, uses model-specific copy, and announces through
  live regions; the composer stays editable with submission guarded so Enter
  keeps focus.
- **Spec register**: `GENERATION_TTL_MS` is the owner-approved canonical
  retention name for Phase 2 and Phase 6; no alias or migration was introduced.
  No live llama.cpp endpoint was configured; live provider behavior remains
  UNVERIFIED.

### Phase 2 second-review addendum (async and probe gaps)

- **Client async ownership**: EventSource-instance ownership (not just id
  match) rejects replaced-source events after same-id Reconnect;
  fatal-verification GETs are aborted and fenced by a stream-operation epoch
  on connect/cancel/unmount; non-404 verification failure shows an explicit
  status-unknown line. Tests cover old-source events, old-GET fencing by
  Cancel and Reconnect, unmount abort, and network-failure status.
- **Send outcome ambiguity**: definite HTTP rejections keep one-click retry;
  lost/invalid responses are "Send unconfirmed" with informed two-click
  confirmation. Lost-response and invalid-202 tests added; 500/413 recovery
  preserved.
- **Button focus**: Send/Cancel/Reconnect use `aria-disabled` with action
  guards; jsdom attribute/guard tests plus real-Chromium keyboard activation
  tests.
- **Probe evidence rules**: verified requires clean stream completion and
  successful payload reads; principal rows aggregate every model's evidence;
  partial models are not exercised; deadlines cover body consumption; finish
  reasons/models/detail length are capped with truncation reporting;
  HTML metacharacters are entity-escaped and the final formatted document is
  tested against injection.
- **Verification determinism**: route-test streams are gated on the observed
  initial snapshot; all terminal counts read through EOF with an overall
  watchdog; composition tests assert every config mapping observably (no
  swapped wiring found).
- **Provider categories/coverage**: `/v1/models` body-stall timeouts map to
  `PROVIDER_TIMEOUT`; metadata-before-terminal, `[DONE]`-without-finish, and
  post-terminal-metadata branches are tested.

### Phase 2 third-review addendum (cancellation and probe aggregation races)

- **Cancel vs verification race**: the stream-operation epoch is advanced and
  fatal verification aborted again immediately before a successful Cancel is
  applied, and every terminal snapshot apply fences older work first. The
  reverse-order regression (`Cancel → CLOSED → Cancel resolves → old GET
resolves`) is tested, not only `CLOSED → Cancel`.
- **Cancel-404 cleanup**: a Cancel 404 for an evicted/missing record reuses
  the fatal-GET 404 missing-generation cleanup (active id, snapshot, stored
  id, and running/guard state cleared with coherent copy); an evicted-record
  Cancel-404 regression is tested.
- **Probe HTTP errors**: a non-OK stream response keeps every principal
  streaming row **UNVERIFIED** (single-model and multi-model alike) and is
  recorded in a separate explicit verified-negative register row; raw upstream
  bodies never reach the notes. A single-model HTTP-500 regression is tested.
- **Probe terminal stop**: the probe stops consumption and cancels the reader
  immediately after the terminal chunk — including when later lines share the
  same network buffer — so a held-open response cannot turn an observed finish
  into a timeout; held-open-after-finish and shared-buffer late-line
  regressions are tested.
- **Aggregate finish evidence**: multi-model finish rows are verified only
  with affirmative `finish_reason` evidence from every probed model; two clean
  `[DONE]` streams with no `finish_reason` keep the aggregate row
  **UNVERIFIED** (regression tested).
- **Aggregate probe bounds**: at most four models are probed under one
  aggregate phase deadline (`max(2×timeout, 500 ms)`), bounding sequential
  work and retained results; overflow models are named in the notes and force
  every aggregate row **UNVERIFIED**. Many-model stalling and model-cap tests
  prove bounded time and truthful overflow reporting.

### Phase 2 fourth-review addendum (terminal-first bounds and availability gating)

- **Incremental bounds vs terminal-first handling (provider and probe)**: both
  SSE readers now parse complete events incrementally and apply their byte caps
  only to the unparsed leftover, after earlier events — especially terminal
  events — have been handled. A single coalesced read whose valid terminal
  event is followed by enough late lines to exceed the cap is honored and every
  later byte is ignored, instead of being rejected before the terminal event is
  seen. Oversized individual events (per-event data bound) and unbounded
  leftovers (no newline) still fail safely. Deterministic single-read
  regressions (injected one-chunk upstreams) cover the coalesced-terminal case
  for both readers plus oversized-leftover and oversized-event boundary cases;
  the coalesced tests fail against the pre-fix code.
- **Availability requires HTTP success and expected shape**: `/props` context
  discovery is verified only for HTTP success with a numeric `n_ctx`, and
  tokenize availability only for HTTP success with an object containing a
  `tokens` array. 404/other negative responses are recorded as explicit
  negative evidence with the row left **UNVERIFIED** (never verified
  availability); wrong-shape 200 and over-bound bodies also stay **UNVERIFIED**.
  Tests cover the default-fixture 404 JSON, wrong-shape 200, over-bound body,
  and valid-success cases, and the aggregate tokenize row preserves
  **UNVERIFIED** when evidence is missing.

### Phase 2 fifth-review addendum (SSE wire bounds and context shape)

- **Every complete line counts toward bounds (provider and probe)**: both SSE
  readers now account every complete line — comments, `event:`/`id:`/`retry:`/
  unknown fields, and blank separators included — toward the per-batch bound
  in UTF-8 wire bytes before the line is handled or discarded. Oversized
  comments and non-data fields can no longer bypass the caps, and a later
  valid terminal cannot retroactively clean an earlier oversized line; only
  bytes after an already honored terminal event are exempt. Deterministic
  single-read regressions cover oversized comment and oversized non-data
  field coalesced with a later valid terminal for both readers; all fail
  against the pre-fix code.
- **Wire-byte accounting**: all bounds in both readers (complete lines, data
  payloads, unparsed leftovers) now count UTF-8 wire bytes via
  `Buffer.byteLength` instead of UTF-16 code units, matching the documented
  byte limits. Multibyte (`€`) boundary tests prove a line/leftover that is
  under the cap in UTF-16 units but over it in wire bytes is rejected; with
  `wireBytes` reverted to UTF-16 length these tests fail while the ASCII
  oversized-line tests still pass, isolating the accounting change.
- **`/props` context length validation**: context discovery is verified only
  when `n_ctx` is a positive integer (`Number.isInteger(nCtx) && nCtx > 0`),
  matching the provider contract. Zero, negative, and fractional values stay
  **UNVERIFIED** with the observed value recorded as negative evidence;
  valid positive-integer success and tokenize behavior are preserved.

### Phase 2 sixth-review addendum (exact SSE terminator bytes)

- **Exact terminator accounting (provider and probe)**: both readers now pass
  the actual line terminator length into complete-line and data-payload
  accounting — 2 bytes for CRLF, 1 for LF, 0 for an unterminated EOF line —
  with the trailing `\r` stripped from line content at extraction. Data-payload
  accounting previously added only 1 byte for CRLF data lines (undercounting by
  1 byte per line), and EOF paths added a phantom newline byte that could
  reject an exact-cap terminal line before it was honored; both are fixed.
  Complete-line CRLF accounting was already numerically exact (the `\r` was
  counted inside the wire-byte length) and is pinned by the new tests.
- **Terminator regressions**: deterministic multi-read tests for both readers
  cover repeated empty `data:\r\n` lines across separate reads tripping the
  cumulative data-event cap at the exact wire-byte boundary (boundary run
  honored, one-line-past run rejected — the latter fails against pre-fix
  code), CRLF comment and non-data field complete-line boundaries with
  just-over counterparts, and a valid terminal line exactly at the cap with no
  trailing LF followed by EOF (honored with zero terminator bytes; fails
  against pre-fix code) plus a one-byte-over counterpart. All prior
  terminal-first, multibyte, oversized-line, and leftover tests still pass.

### Phase 4 — Authentication and multi-user (implemented locally)

- Small local commits cover canonical accounts/CLI, sessions/CSRF/auth rate limits, registry initialization and concurrent uniqueness, owner-scoped façades, authenticated production routes, client auth flows, real end-to-end verification, and these documentation updates. Exact hashes are recorded in git history and final gate evidence in the delivered phase report; no push, merge, or tag was performed by the implementation agent.
- Implemented strict canonical `user.json` accounts and derived username index, case-insensitive uniqueness under the registry lock, Argon2id through the maintained `argon2` package, closed/open registration, prompt/stdin-only `user:create`, both adoption/default paths, hashed-token server-side sessions, secure cookies, absolute/idle expiry and cleanup, login/password rotation, logout, own-password change, immediate role/disable effects, and canonical user reload on every authenticated request.
- Enforced session-only identity and required-`userId` storage/service boundaries, generation `ownerId`, cross-user 404, actual router inventory auth/CSRF checks, login/register origin checks, fixed in-memory auth limits with `RATE_LIMITED`/`Retry-After`, and Phase 4 disable cancellation/completion arbitration with exactly one actual terminal event and no durable generation artifacts. Added the minimal client auth screens and one shared credential/CSRF fetch wrapper.
- Verification coverage includes `scripts/verify-auth.ts` (real CLI → login → conversation/SSE → second-user isolation → logout → disabled-user flow), authenticated persistence restarts, a direct canonical-account `npm run index:rebuild` smoke test, enumerated protected/mutation routes, cross-user isolation, revoked/disabled users, fixation, absolute/idle expiry, role changes, registration modes, concurrent uniqueness, secret-free responses/logs, CLI paths, request-identity source checks, CSRF failures, both disable race orderings, and rate-limit limits/windows/`Retry-After`.
- Decisions: passwords have only the specified 1–128-character bound; open registration does not implicitly authenticate; the raw CSRF secret remains only in disposable mode-`0600` server-side session records so session status can return the same token; legacy single-user adapters are explicit test wiring only. Promotion rotates the presented session token while preserving CSRF and absolute expiry; demotion, disable, and password changes revoke all sessions. The sole new direct dependency is `argon2`, justified by the requirement for maintained Argon2id without custom password cryptography.
- Remaining limits: single-process locks/rate-limit state, Windows directory-`fsync` caveat, process-local generation acceptance with the documented crash exception, no admin UI/routes, email reset/verification, OAuth, non-auth rate limits, Phase 5 provider validation, or Phase 6 durable checkpoints/WAL/replay/recovery. Live llama.cpp behavior remains **UNVERIFIED**.

### Phase 5 — Providers and models (implemented locally)

- **Implemented:** authoritative `_system/providers.json` loading with missing-file `local` bootstrap and invalid-entry isolation; a shared multi-provider registry; per-provider TTL discovery with stale-while-revalidate/manual refresh/last-good policy; pre-admission and conversation-locked dispatch pair validation; normalized provider/discovery errors; capability-source and exact-body counting evidence; verified context policy; complete request-time SSRF checks with DNS pinning and redirect refusal; authenticated non-sensitive provider/grouped-model routes; and a grouped mid-conversation model selector. Existing assistant v1 `provider`/`model` attributes are filled without a format change, and historical tool blocks remain transcript-only.
- **Named verification:** `provider-pair-generation.test.ts`, `provider-generation-policy.test.ts`, `registry.test.ts`, `provider-models.test.ts`, `capabilities.test.ts`, `provider-config.test.ts`, `ssrf.test.ts`, `guarded-fetch.test.ts`, `provider-discovery-http.test.ts`, and `ProviderConversationPanel.test.tsx`. `scripts/verify-providers.ts` adds real two-provider/auth/discovery/SSRF flows to `npm run verify`; the Phase 4 `scripts/verify-auth.ts` flow is preserved.
- **Decisions:** `providerId` is optional and defaults to `local` only for backward-compatible Phase 3/4 requests; the Phase 5 client always sends the pair. A missing file with no `LLAMA_BASE_URL` bootstraps an empty authoritative array. The existing no-query base-URL rule is retained in addition to the Phase 5 restrictions. Schema-valid explicit config `contextTokens` is config-verified; discovered context and capabilities require separate verified evidence. The legacy flat models API remains for embedders without a registry, while production uses grouped DTOs. No dependency was added; Node's built-in HTTP/HTTPS/DNS/stream APIs implement pinning.
- **Remaining limits:** live llama.cpp discovery, capabilities, context lengths, and exact-body counting remain **UNVERIFIED**, so the mandatory fallback is used. Admin provider routes/UI and runtime file editing arrive in Phase 9; non-OpenAI-compatible kinds and live tool execution are out of scope. Phase 6 durable acceptance/checkpoints/WAL/replay/recovery and its DTO dispositions are not implemented. Deployment remains single-process, with the existing Windows directory-`fsync` caveat. No push, merge, or tag is created.

### Specification resolutions and registered decisions

**Specification revision 11:** the following registered decisions are incorporated. No registered owner stop remains in this document.

| Decision                          | Normative resolution                                                                                                                          |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Phase 4 `RATE_LIMITED` / INV-29   | Contracts introduces the error code and INV-29 in Phase 4. Phase 4 owns basic in-memory auth limits; Phase 12 owns the full strategy.         |
| Retention variable                | `GENERATION_TTL_MS` is canonical for Phase 2 and Phase 6; no alias or migration is introduced.                                                |
| Reduced-motion invariant (INV-31) | Registered in Contracts §8 for Phase 6 streaming and Phase 7 UI reduced-motion behavior.                                                      |
| Focus invariant (INV-30)          | Registered in Contracts §8 for Phase 7 route/overlay focus management.                                                                        |
| Phase inventory                   | The 17 `.Phases/` prompts are authoritative; PLAN and research-document references to other phase counts are superseded or marked historical. |

- **Inventory mapping:** the media viewer referenced by Phase 15 is implemented within Phase 15 because no separate media-viewer prompt exists. Tool blocks and live tools are covered by Phases 3, 16, and 17; web search is Phase 16. Auto compaction and separate Phase 18/19 browsing/compaction work are outside the authoritative 17-phase goal.
- **Local workflow:** each phase requires a local `phase-N` branch, small commits, required gates, and a phase report. Tags are created only when explicitly requested; no push or merge is permitted.
