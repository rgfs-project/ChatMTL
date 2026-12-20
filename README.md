# ChatDS

A self-hosted chat application with canonical Markdown storage, a server-owned llama.cpp provider, and a privacy-first, single-process architecture. Multi-user and multi-provider boundaries are planned for Phases 4 and 5.

> **Status**: Phases 1–3 are implemented locally — foundation, the server-owned llama.cpp provider, and persistent canonical Markdown conversations with a derived index, atomic writes, process-local generation acceptance, and a minimal conversation UI. Phases 4–17 remain planned; Phase 6 durable checkpoints/WAL/replay/recovery are not implemented. Independent review and any `phase-3` tag decision are coordinated by the parent. See [Development Phases](#development-phases).

## Overview

ChatDS is built on the principle that **the workspace belongs to the user**. Conversations are stored as human-readable Markdown files, the model/provider is replaceable, and all persistent state lives under a single `data/` directory that you control.

### Key Principles

- **Markdown is canonical** — Conversations are stored as structured Markdown files you can read, edit, and back up
- **Server-owned generation** — The server manages the LLM lifecycle; the browser is a thin client
- **Local-first** — Single-process, single-host deployment with no cloud dependencies
- **Single-user for Phase 3** — A validated `LOCAL_USER_ID` selects the only data directory; authentication and isolated multi-user access arrive in Phase 4
- **Provider boundary** — One server-owned llama.cpp provider is implemented; multi-provider configuration and SSRF protections arrive in Phase 5

## Tech Stack

- **Frontend**: React 19 + TypeScript + Vite
- **Backend**: Node 22 + Express 5 + TypeScript
- **Storage**: Filesystem (Markdown + JSON)
- **Streaming**: Server-Sent Events (SSE)
- **Testing**: Vitest, Supertest, jsdom (Playwright from Phase 6)

## Project Structure

```
client/                     # React 19 + TypeScript + Vite frontend
├── index.html              # Pre-paint color-scheme script (docs/DESIGN.md §8)
└── src/
    ├── main.tsx            # Entry point (React StrictMode)
    ├── App.tsx             # Conversation panel + retained health status layout
    ├── ConversationPanel.tsx # Minimal list/create/open/rename/delete/send UI (Phase 3)
    ├── GenerationPanel.tsx # Legacy Phase 2 panel retained for its direct tests
    ├── HealthStatus.tsx    # Phase 1 loading / error / result behavior
    ├── api/                # Typed health, conversation, model, generation, and SSE clients
    └── styles.css          # Flat design tokens, light/dark (docs/DESIGN.md)
server/                     # Node 22 + Express 5 + TypeScript backend
└── src/
    ├── index.ts            # Boot: config → provider → storage/index readiness → listen
    ├── app.ts              # Express wiring: JSON limit → routes → 404 → errors
    ├── config.ts           # Environment validated once at boot (fail fast)
    ├── logger.ts           # Structured JSON logs with secret redaction
    ├── validation.ts       # Strict Zod bodies; unknown fields rejected
    ├── shutdown.ts         # Graceful SIGINT/SIGTERM shutdown
    ├── errors/app-error.ts # AppError → canonical status/code/details
    ├── middleware/         # Canonical error handler + 404 handler
    ├── providers/          # Minimal Provider interface + llama.cpp HTTP/SSE adapter
    ├── storage/            # Safe paths, atomic writes, keyed locks, canonical conversations
    ├── conversations/      # Rebuildable derived index and pure tool-writer admission
    ├── generations/        # Persistent Phase 3 manager + retained legacy Phase 2 manager
    ├── routes/             # Health, models, conversation CRUD, generation/snapshot/cancel/SSE
    └── testing/            # Deterministic in-process HTTP provider and SSE reader
shared/                     # Shared types/DTOs via the @shared/* alias
└── src/
    ├── errors.ts           # Phase 1–3 ErrorCode + canonical error DTO
    ├── conversation.ts     # Canonical v1 model + explicit conversation DTOs
    ├── conversation-format.ts # Strict v1 parser, pure serializer, normalization, CR stuffing
    ├── conversation-guards.ts # Runtime conversation DTO guards
    ├── generation.ts       # Explicit model/generation DTOs + runtime guards
    ├── health.ts           # HealthResponse DTO + builder + runtime guard
    └── version.ts          # APP_VERSION (test-locked to package.json)
scripts/
├── verify.mjs              # Build + production smoke test (ephemeral port)
├── verify-generation.ts    # Real HTTP/SSE generation, reconnect, cancel verification
├── verify-persistence.ts   # Real persistence/restart/rebuild/corruption/delete verification
├── rebuild-index.ts        # Internal derived-index rebuild entry point
├── verify-dev-server.mjs   # Identity-verified direct dev:server smoke + cleanup
├── probe-provider.ts       # Gated, sanitized live llama.cpp observation probe
└── verify-dev-server.test.mjs # Fail-closed command parser regressions
.github/
├── workflows/ci.yml        # Every quality gate + npm audit on each push
├── workflows/codeql.yml    # CodeQL security analysis
└── dependabot.yml          # Weekly grouped dependency updates
.Phases/                    # Phase-by-phase implementation prompts
├── 00-contracts.md         # Shared contracts (storage, format, invariants)
├── phase-01-foundation.md  # Project setup, CI, health endpoint
├── phase-02-llamacpp-chat.md
├── phase-03-persistence.md
├── phase-04-auth-multiuser.md
├── phase-05-providers-models.md
├── phase-06-production-streaming.md
├── phase-07-core-ui.md
├── phase-08-state-loading.md
├── phase-09-admin.md
├── phase-10-mobile.md
├── phase-11-uploads.md
├── phase-12-security-hardening.md
├── phase-13-testing-reliability.md
├── phase-14-visual-polish.md
├── phase-15-file-preview.md
├── phase-16-web-search.md
├── phase-17-kiwix.md
└── instructions.md         # Additional UI behavior specifications
```

## Development Phases

The project has 17 phase prompts, each building on the previous. Phases 1–3
are implemented locally; Phases 4–17 remain planned:

| Phase | Focus           | Key Deliverables                                         |
| ----- | --------------- | -------------------------------------------------------- |
| 1     | Foundation      | Project setup, CI, error handling, health endpoint       |
| 2     | LLM Integration | llama.cpp provider, SSE streaming, generation lifecycle  |
| 3     | Persistence     | Markdown storage, conversation index, atomic writes      |
| 4     | Auth            | Multi-user, sessions, CSRF, authorization                |
| 5     | Providers       | Multi-provider support, model discovery, SSRF protection |
| 6     | Streaming       | Replay, reconnection, checkpoints, restart recovery      |
| 7     | Core UI         | Chat interface, Markdown rendering, scroll management    |
| 8     | State           | Client state, optimistic updates, request lifecycle      |
| 9     | Admin           | User management, provider config, audit log              |
| 10    | Mobile          | Responsive layout, touch interactions                    |
| 11    | Uploads         | File attachments, image support, quotas                  |
| 12    | Security        | Rate limiting, CSP, security hardening                   |
| 13    | Testing         | Invariant audit, E2E coverage, clean-checkout proof      |
| 14    | Polish          | Design tokens, themes, accessibility (WCAG 2.2 AA)       |
| 15    | File Preview    | Inline image, text, and code attachment previews         |
| 16    | Web Search      | Server-side web search and page-content extraction       |
| 17    | Kiwix           | Offline ZIM library search and source citations          |

## Getting Started

### Prerequisites

- Node.js 22 (see `.nvmrc`; `engines` enforces `>=22 <23`)
- npm 10+

### Installation

```bash
npm ci
cp .env.example .env   # optional; safe defaults work without it
npm run dev
```

`npm run dev` starts both the API server (http://127.0.0.1:3000) and the Vite
dev client (http://localhost:5173), which proxies `/api` to the server. Open
the client URL to create, open, rename, delete, and send persistent conversations
alongside the retained health status. Set `LLAMA_BASE_URL` to a llama.cpp server
root (for example `http://127.0.0.1:8080`) before starting generation; without
it, health, conversation CRUD, and the UI still boot but model/generation routes
return `PROVIDER_UNAVAILABLE`. `LOCAL_USER_ID` defaults to the fixed UUID in
`.env.example` and is never accepted from request input.

### Configuration

One module (`server/src/config.ts`) validates the environment once at boot and
fails fast with a clear message. Supported variables (see `.env.example`):

| Variable                 | Default                      | Meaning                                                                                                                             |
| ------------------------ | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                   | `3000`                       | HTTP port (`0` = ephemeral, used by `verify`)                                                                                       |
| `DATA_DIR`               | `./data`                     | Persistent boundary for canonical Markdown, sidecars, deletion marks, and the derived index                                         |
| `LOCAL_USER_ID`          | fixed UUID in `.env.example` | Only Phase 3 user-directory identity; validated as a canonical lowercase UUID at boot                                               |
| `NODE_ENV`               | `development`                | `development` \| `test` \| `production`                                                                                             |
| `LOG_LEVEL`              | `info`                       | `debug` \| `info` \| `warn` \| `error`                                                                                              |
| `LLAMA_BASE_URL`         | unset                        | llama.cpp server root; enables the server-side provider                                                                             |
| `LLAMA_API_KEY`          | unset                        | Optional bearer credential, used only by the server                                                                                 |
| `PROVIDER_TIMEOUT_MS`    | `120000`                     | Upstream and generation deadline (max `2147483647`)                                                                                 |
| `DEFAULT_CONTEXT_TOKENS` | `4096`                       | Required UNVERIFIED-provider fallback for exact initial prompt budgeting                                                            |
| `MAX_OUTPUT_TOKENS`      | `2048`                       | `max_tokens` sent on each chat completion                                                                                           |
| `GENERATION_TTL_MS`      | `3600000`                    | Terminal-only in-memory housekeeping retention (max `2147483647`; Phase 6 `GENERATION_RETENTION_MS` naming stop remains unresolved) |
| `GENERATION_CAP`         | `100`                        | Maximum accepted records plus reversible reservations; full submissions return 409 without eviction                                 |
| `SSE_HEARTBEAT_MS`       | `15000`                      | Heartbeat interval, capped at the contract maximum                                                                                  |

The server binds to loopback (`127.0.0.1`) only — ChatDS is local-first and
single-process.

### HTTP and SSE API

JSON routes use strict schemas that reject unknown fields. Errors use
`{ "error": { "code", "message", "details"? } }`; details never contain paths,
stacks, upstream bodies, or secrets.

#### Conversations

- `GET /api/conversations` → `{ "conversations": [...] }` from the derived index.
  Every entry contains `id`, `title`, `createdAt`, `updatedAt`, `messageCount`,
  and `malformed`. Malformed files remain listed.
- `POST /api/conversations` with `{}` → `201` and an explicit
  conversation detail DTO. New conversations are titled `New conversation`.
  Client-supplied titles, timestamps, and unknown fields are rejected.
- `GET /api/conversations/:id` → the canonical detail DTO. Missing/deleted ids
  return `404 NOT_FOUND`; malformed content returns `422 CONVERSATION_MALFORMED`;
  filesystem failures remain I/O errors and map to safe `INTERNAL`.
- `PATCH /api/conversations/:id` with exactly `{ "title" }` → the updated detail.
  `createdAt` is immutable, `updatedAt` is storage-owned, and explicit rename
  disables automatic titling. Client timestamps are rejected, not ignored.
- `DELETE /api/conversations/:id` → `204`. Deletion first creates the durable
  `.<uuid>.deleting` mark, aborts registered work, removes the marked Markdown
  and then its `.tools.json` sidecar, and removes the derived entry. Malformed
  conversations can be deleted without being repaired or parsed for resurrection.

The Markdown files are canonical. `index/chats.json` is derived and rebuildable;
hand edits appear after a manual rebuild or restart, not because the index is
authoritative.

#### Models and generation

- `GET /api/models` → `{ "models": [{ "id", "contextLength"? }] }`. Discovery is
  server-side and upstream-only fields are stripped.
- `POST /api/generations` with exactly
  `{ "conversationId", "model", "content" }` → `202` with exactly
  `{ "generationId", "userMessageId", "assistantMessageId" }`.
  The legacy Phase 2 `{ "model", "messages" }` shape is not accepted by the
  production Phase 3 manager.
- Admission holds the conversation lock through parent/active/model validation,
  cap-queue revalidation, reversible reservation, durable user append, exact
  prompt assembly/truncation/budgeting, and in-memory acceptance. The server
  attempts `202` after lock release and only then starts provider work. A lost
  response does not cancel accepted process-local work.
- Definitive pre-append failures use `details.persistence: "none"`. This includes
  schema/body-parser errors, missing/malformed parents, `409 GENERATION_IN_PROGRESS`,
  `409 GENERATION_CAPACITY`, and model/provider discovery failures. A full
  submission never evicts a victim. Model discovery refreshes once on a miss and
  is checked again immediately before dispatch.
- Initial budget exhaustion returns `422 CONTEXT_TOO_LARGE` before acceptance or
  provider call with `details: { "persistence": "user-appended", "userMessageId" }`.
  The user remains durable and unanswered; no assistant/tool block, accepted
  record, reservation, or generation terminal event is created.
- `GET /api/generations/:id` returns the explicit current-process snapshot.
  `POST /api/generations/:id/cancel` accepts an empty JSON body and waits for the
  canonical terminal disposition. `GET /api/generations/:id/stream` uses the
  required SSE headers and heartbeats; disconnect cleanup never cancels work.

Phase 3 snapshots, acceptance, cap reservations, and observation queues are
process-local. There is no durable lost-`202` recovery, replay cursor,
`commitPending`, WAL, `evictedAt`, or `latestAttempt` in this phase.

#### Prompt assembly and minimal UI

Initial prompts come from canonical storage only: all system messages first,
then user/assistant bodies in order. Reasoning, empty assistants, and every
canonical tool block are omitted; omitted tools have zero prompt cost and are
never flattened into other messages or replayed. Live tool execution and live
settings-write APIs are not implemented in Phase 3.

The provider and budget share the exact request serializer. Because live
context-length and request-counting evidence is UNVERIFIED, the budget is
`DEFAULT_CONTEXT_TOKENS - MAX_OUTPUT_TOKENS` and the count is exactly
`ceil(UTF8ByteLength(exactSerializedRequestBody) / 3)`. Only the oldest eligible
non-system history is dropped in memory.

The minimal UI supports conversation list/create/open/rename/delete/send and
canonical reload after acceptance/terminal transitions. Definite pre-append
errors restore the draft for explicit retry. Post-append and ambiguous outcomes
block another send until explicit conversation reopening; there is no automatic
or one-click duplicate submission. Phase 7 layout work is not included.

The deterministic provider is an in-process test double, not evidence about a
live llama.cpp server. Live provider behavior remains **UNVERIFIED**; see
`docs/provider-notes.md`.

### Scripts

| Script               | What it does                                                            |
| -------------------- | ----------------------------------------------------------------------- |
| `dev`                | Run dev server + dev client together                                    |
| `dev:server`         | API server with Node watch reload (`node --watch --import tsx`)         |
| `dev:client`         | Vite dev client with `/api` proxy                                       |
| `build`              | Build client (Vite) and server (esbuild bundle) into `dist/`            |
| `start`              | Run the built server (`node dist/server/index.js`)                      |
| `preview`            | Serve the built client (Vite preview, `/api` proxied)                   |
| `test`               | Run the Vitest suite (server, shared, client)                           |
| `test:watch`         | Vitest in watch mode                                                    |
| `typecheck`          | Strict TypeScript check across all projects                             |
| `lint`               | ESLint 9 flat config                                                    |
| `format`             | Prettier write                                                          |
| `format:check`       | Prettier check (CI gate)                                                |
| `probe:provider`     | Run the gated, sanitized live provider probe                            |
| `index:rebuild`      | Rebuild the derived conversation index from canonical Markdown          |
| `verify:generation`  | Real in-process HTTP/SSE generation/reconnect/cancel check              |
| `verify:persistence` | Real create/generate/restart/rebuild/hand-edit/corruption/delete check  |
| `verify`             | Production + generation/SSE + persistence + identity-verified dev smoke |

`dev:server` uses Node's built-in watch mode with `tsx` loaded through
`--import`, replacing the former `tsx watch` command that could not start its
child under `concurrently` on Windows. `scripts/verify-dev-server.mjs` reads
that command, accepts only a direct `node ...` form with `shell: false`, and
checks startup plus the exact health DTO on an ephemeral port. It does not
prove `concurrently`, proxy interaction, or watch reload.

### Building

```bash
npm run build
npm start        # API on http://127.0.0.1:3000
npm run preview  # built client on http://localhost:4173 (proxies /api)
```

### Testing

```bash
npm test           # Unit + real HTTP/SSE + client (jsdom) tests
npm run test:watch # Watch mode
npm run verify     # Production + generation/SSE + persistence + direct dev smoke
npm run verify:persistence # Real canonical restart/rebuild/corruption/delete flow
npm run index:rebuild      # Manual derived-index rebuild using configured DATA_DIR
npm run probe:provider     # Optional live probe; skipped when LLAMA_BASE_URL is unset
```

End-to-end Playwright tests are introduced in Phase 6; no Playwright project
dependency is added through Phase 3. Invariants INV-01…INV-14 are covered by tests
named with their invariant id; see [ARCHITECTURE.md](ARCHITECTURE.md) for the
mapping. Format tests include fast-check properties and 2,341 exhaustive valid
body models; phase verification also runs the complete suite ten times to check
for flakiness. The deterministic provider is an in-process HTTP test double, not
a claim about a live llama.cpp server. See [docs/provider-notes.md](docs/provider-notes.md)
for verified fixture behavior and every live item currently marked UNVERIFIED.

## CI

On `ubuntu-latest` and `windows-latest` (20-minute job timeout), every push and
pull request runs (`.github/workflows/ci.yml`): `format:check`, `lint`,
`typecheck`, `test`, `build`, `verify`, and
`npm audit --omit=dev --audit-level=high` (blocks on high/critical findings).
`verify` includes production, real HTTP/SSE generation/disconnect/reconnect/cancel,
canonical persistence/restart/index-rebuild/hand-edit/malformed-isolation/delete
verification, and direct `dev:server` startup/HTTP smoke tests; it does not assert
`concurrently`, proxy interaction, or watch reload. See the
post-phase verification addendum in [ARCHITECTURE.md](ARCHITECTURE.md) for
cleanup boundaries and residual limits. `.github/workflows/codeql.yml` runs
CodeQL analysis for JavaScript/TypeScript, and `.github/dependabot.yml` opens
weekly, grouped dependency PRs (production vs development).

## Conversation Markdown

Conversations use the Phase 3 `formatVersion: 1` Markdown format with exactly
four ordered front-matter keys (`formatVersion`, `title`, `createdAt`, `updatedAt`) and
`system`, `user`, `reasoning`, `assistant`, and `tool` blocks. The strict parser
and pure serializer live in `shared/src/conversation-format.ts`; tool-owned
attribute/JSON rules and legacy `provider`/`model` compatibility are defined in
`docs/ADR-0001-tool-blocks-v1.md`.

Framing uses LF. To preserve CR content, each serialized body plus its framing
separator applies exact CR stuffing: replace every `\r\n` with `\r\r\n`.
The parser's global CRLF → LF normalization removes exactly one stuffed CR.
This serialization rule does not change the valid canonical body model. Raw
CRLF/BOM input normalization, leading/trailing empty-line removal, delimiter
escaping, and valid-model `parse(serialize(x))` round trips are separate rules
and test domains. See contracts §§3.2–3.6 for the normative grammar.

## Data Storage

All persistent state lives under `data/`:

```
data/
├── <user-uuid>/
│   ├── user.json                    # Account record (Phase 4)
│   ├── chats/
│   │   ├── <conversation-uuid>.md         # Canonical conversation
│   │   ├── .<conversation-uuid>.deleting  # Durable deletion mark; never indexed
│   │   └── <conversation-uuid>.tools.json # Per-conversation tool settings
│   ├── attachments/<uuid>/          # File attachments (Phase 11)
│   └── index/
│       ├── chats.json               # Derived index (rebuildable)
│       └── chats.dirty              # Derived rebuild marker
└── _system/
    ├── users.index.json             # Username → UUID map (Phase 4)
    ├── sessions/                    # Server-side sessions (Phase 4)
    ├── generations/<uuid>.json      # Generation checkpoints (Phase 6; not implemented)
    ├── generations/<uuid>.wal.jsonl # fsynced output WAL (Phase 6; not implemented)
    ├── providers.json               # Provider configuration (Phase 5; contains secrets)
    ├── settings.json                # Admin settings (Phase 9)
    └── audit/                       # Admin audit log (Phase 9)
```

**Backup**: Back up the entire `data/` directory and treat it as confidential.
The `index/` subdirectory is derived and optional in a backup because it can be
rebuilt with `npm run index:rebuild`; canonical Markdown, deletion marks, and
sidecars must be preserved.

**Phase 3 durability limits**:

- **Single process only.** In-process conversation/cap/index queues are not
  multi-process or multi-host locks. Do not run multiple writers against one
  `DATA_DIR`.
- Canonical writes use a same-directory temp file, file `fsync`, rename, and
  parent-directory `fsync` where supported. Recognized old temp files are
  removed at startup; known or uncertain cleanup/inventory failures abort before
  requests. POSIX directories/files are `0700`/`0600`.
- **Windows caveat:** Node does not provide usable directory `fsync` on Windows,
  and rename-over-existing semantics differ from POSIX. File `fsync` and rename
  are still used, but the directory-durability caveat is explicit rather than
  claiming equivalent guarantees.
- Acceptance, cap reservations, terminal records, and observation queues are
  process-local. A crash before terminal Markdown write leaves the durable user
  unanswered with no assistant and no recovery claim. Durable lost-`202`
  recovery, checkpoints, WAL, `commitPending`, `evictedAt`, stable replay, and
  `latestAttempt` belong to Phase 6 and are not implemented.
- Malformed Markdown is never repaired, normalized, truncated, or rewritten by
  the application. It stays listed as malformed, reads/mutations fail, and
  deletion remains available. Filesystem errors are not mislabeled as malformed.
- Tool sidecars use exactly `{ "disabledTools": [...] }`. Missing means no
  disables only for an existing valid nondeleted parent; invalid or unreadable
  present content disables every tool and remains unchanged for diagnosis.
  Phase 3 defines canonical tool blocks and sidecar read/delete rules only; it
  has no live tool execution or settings-write API.
- Registered owner stops, including `GENERATION_TTL_MS` versus
  `GENERATION_RETENTION_MS`, remain unresolved. Live llama.cpp behavior remains
  **UNVERIFIED**; no live-provider or request-counting capability is claimed.

## Documentation

- [PLAN.md](PLAN.md) — Implementation strategy and phase overview
- [docs/DESIGN.md](docs/DESIGN.md) — Design decisions and visual direction
- [docs/ADR-0001-tool-blocks-v1.md](docs/ADR-0001-tool-blocks-v1.md) — Accepted v1 tool-block grammar and prompt rules
- [docs/provider-notes.md](docs/provider-notes.md) — Live probe register and UNVERIFIED limitations
- [docs/GAP-ANALYSIS.md](docs/GAP-ANALYSIS.md) — Gap analysis from multi-skill review
- [docs/SKILL-ANALYSIS.md](docs/SKILL-ANALYSIS.md) — Complete 12-skill analysis findings
- [docs/research/unsloth-web-search-findings.md](docs/research/unsloth-web-search-findings.md) — Web search research
- [VIBE.md](VIBE.md) — Guidance for AI-assisted development
- [.Phases/00-contracts.md](.Phases/00-contracts.md) — Authoritative system specification
- [.Phases/README.md](.Phases/README.md) — Phase prompt usage guide

## Security

Phases 1–3 currently provide canonical errors, strict request validation,
explicit DTOs, loopback-only binding, structured log redaction, server-only
provider credentials, normalized provider failures, SSE observation that does
not cancel on disconnect, configured-only local identity, centralized safe
paths, and fail-closed canonical deletion. Authentication is not implemented;
`LOCAL_USER_ID` is temporary Phase 3 identity, not an auth boundary. The
following features are **planned, not yet implemented**:

- Passwords hashed with Argon2id and session tokens hashed at rest (Phase 4)
- CSRF protection on state-changing routes (Phase 4)
- SSRF protection for provider endpoints (Phase 5)
- Content sniffing for file uploads (Phase 11)
- Strict CSP headers and security hardening (Phase 12)
- Rate limiting on auth and generation endpoints (Phases 4 and 12)

See [Phase 12](.Phases/phase-12-security-hardening.md) for the complete
security-hardening checklist and the earlier phase prompts for their scoped
security deliverables.

## License

MIT — see [LICENSE](LICENSE).
