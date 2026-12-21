# ChatDS

A self-hosted chat application with canonical Markdown storage, authenticated multi-user isolation, validated multi-provider generation, SSRF protection, and a privacy-first, single-process architecture.

> **Status**: Phases 1–5 are implemented locally — foundation, the server-owned OpenAI-compatible provider, persistent canonical Markdown conversations with a derived index, atomic writes, process-local generation acceptance, authenticated multi-user access, and multi-provider model discovery/validation with SSRF protection. Phases 6–17 remain planned; Phase 6 durable checkpoints/WAL/replay/recovery are not implemented. Specification revision 11 decisions are incorporated; phase branches remain local and untagged unless explicitly requested. See [Development Phases](#development-phases).

## Overview

ChatDS is built on the principle that **the workspace belongs to the user**. Conversations are stored as human-readable Markdown files, the model/provider is replaceable, and all persistent state lives under a single `data/` directory that you control.

### Key Principles

- **Markdown is canonical** — Conversations are stored as structured Markdown files you can read, edit, and back up
- **Server-owned generation** — The server manages the LLM lifecycle; the browser is a thin client
- **Local-first** — Single-process, single-host deployment with no cloud dependencies
- **Authenticated multi-user** — Canonical per-user accounts, Argon2id passwords, server-side sessions, CSRF protection, and owner-scoped storage keep each user's data isolated; `LOCAL_USER_ID` is used only by the explicit legacy-data adoption CLI
- **Provider boundary** — Server-owned OpenAI-compatible providers use validated `(providerId, modelId)` pairs, per-provider discovery caches, capability evidence, and request-time SSRF protection; live llama.cpp behavior remains UNVERIFIED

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
    ├── main.tsx            # Entry point (React StrictMode + AuthProvider)
    ├── App.tsx             # Auth-state gate + conversation/health layout
    ├── auth/               # Session bootstrap, login/register, logout/password screens
    ├── ConversationPanel.tsx # Minimal list/create/open/rename/delete/send UI (Phase 3)
    ├── GenerationPanel.tsx # Legacy Phase 2 panel retained for its direct tests
    ├── HealthStatus.tsx    # Phase 1 loading / error / result behavior
    ├── api/                # Shared credential/CSRF fetch wrapper + typed API clients
    └── styles.css          # Flat design tokens, light/dark (docs/DESIGN.md)
server/                     # Node 22 + Express 5 + TypeScript backend
└── src/
    ├── index.ts            # Boot: config → accounts/provider/storage readiness → listen
    ├── app.ts              # JSON limit → public/protected routes → 404 → errors
    ├── composition.ts      # Production account/session/owner-scoped service wiring
    ├── config.ts           # Environment validated once at boot (fail fast)
    ├── logger.ts           # Structured JSON logs with secret redaction
    ├── validation.ts       # Strict Zod bodies; unknown fields rejected
    ├── shutdown.ts         # Graceful SIGINT/SIGTERM shutdown
    ├── errors/app-error.ts # AppError → canonical status/code/details
    ├── auth/               # Canonical users, Argon2id, sessions, CSRF, auth rate limits
    ├── middleware/         # Canonical error handler + 404 handler
    ├── providers/          # Provider registry/config, discovery cache, SSRF transport + OpenAI-compatible adapter
    ├── storage/            # Safe paths, atomic writes, keyed locks, canonical conversations
    ├── conversations/      # Rebuildable derived index + required-userId façades
    ├── generations/        # Owner-scoped persistent manager + retained legacy manager
    ├── routes/             # Auth, health, models, conversations, generation/snapshot/cancel/SSE
    └── testing/            # Deterministic provider, SSE reader, explicit legacy test auth
shared/                     # Shared types/DTOs via the @shared/* alias
└── src/
    ├── errors.ts           # Phase 1–5 ErrorCode + canonical error DTO
    ├── auth.ts             # Username/password rules + public user/session DTO guards
    ├── conversation.ts     # Canonical v1 model + explicit conversation DTOs
    ├── conversation-format.ts # Strict v1 parser, pure serializer, normalization, CR stuffing
    ├── conversation-guards.ts # Runtime conversation DTO guards
    ├── generation.ts       # Explicit model/generation DTOs + runtime guards
    ├── health.ts           # HealthResponse DTO + builder + runtime guard
    └── version.ts          # APP_VERSION (test-locked to package.json)
scripts/
├── verify.mjs              # Build + production smoke test (ephemeral port)
├── user-create.ts          # First-admin/user CLI; password only from prompt/stdin
├── verify-auth.ts          # Real CLI → login → conversation/SSE → isolation/logout/disable flow
├── verify-providers.ts     # Real auth + two providers + discovery/stale/SSRF verification
├── verify-generation.ts    # Real HTTP/SSE generation, reconnect, cancel verification
├── verify-persistence.ts   # Authenticated persistence/restart/rebuild/corruption/delete verification
├── rebuild-index.ts        # Rebuild every canonical account's derived conversation index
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

The project has 17 phase prompts, each building on the previous. Phases 1–5
are implemented locally; Phases 6–17 remain planned:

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
npm run user:create -- --username admin --admin
npm run dev
```

The user-creation command reads the password only from a masked interactive
prompt or stdin; passwords are never accepted through argv. Create the first
admin before logging in. Registration is `closed` by default. To allow public
self-registration, set `REGISTRATION_MODE=open` before starting the server;
successful registration still requires an explicit login. To adopt the existing
Phase 3 directory into a new account, explicitly add `--adopt-local-data` to
`user:create`; without that flag, creation uses a fresh UUID and leaves legacy
data untouched and unowned.

`npm run dev` starts both the API server (http://127.0.0.1:3000) and the Vite
dev client (http://localhost:5173), which proxies `/api` to the server. Open
the client URL to log in, then create, open, rename, delete, and send persistent
conversations alongside the retained health status. The account panel provides
logout and own-password change. On first boot with no `_system/providers.json`,
set `LLAMA_BASE_URL` to a llama.cpp server root (for example
`http://127.0.0.1:8080`) and optionally `LLAMA_API_KEY` to bootstrap one `local`
provider. After that, the file is authoritative; edit it and restart to change
providers. Without any configured provider, health, login, conversation CRUD,
and the UI still boot but model/generation routes return `PROVIDER_UNAVAILABLE`.
See [Provider configuration](#provider-configuration-phase-5). Production identity
comes only from the server-side session; `LOCAL_USER_ID` is never accepted from
request input and is resolved only by the explicit adoption CLI.

### Configuration

One module (`server/src/config.ts`) validates the environment once at boot and
fails fast with a clear message. Supported variables (see `.env.example`):

| Variable                       | Default                      | Meaning                                                                                                        |
| ------------------------------ | ---------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `PORT`                         | `3000`                       | HTTP port (`0` = ephemeral, used by `verify`)                                                                  |
| `DATA_DIR`                     | `./data`                     | Persistent boundary for canonical accounts, Markdown, sidecars, deletion marks, sessions, and derived indexes  |
| `LOCAL_USER_ID`                | fixed UUID in `.env.example` | Legacy directory id used only by explicit `user:create --adopt-local-data`; never request identity             |
| `NODE_ENV`                     | `development`                | `development` \| `test` \| `production`; production adds the Secure cookie flag                                |
| `LOG_LEVEL`                    | `info`                       | `debug` \| `info` \| `warn` \| `error`                                                                         |
| `REGISTRATION_MODE`            | `closed`                     | `closed` \| `open`; open registration does not implicitly authenticate                                         |
| `SESSION_ABSOLUTE_TTL`         | `604800000`                  | Absolute session lifetime in ms (7 days; max `2147483647`)                                                     |
| `SESSION_IDLE_TTL`             | `86400000`                   | Idle session lifetime in ms (1 day; slides on authenticated use)                                               |
| `LLAMA_BASE_URL`               | unset                        | Missing-file bootstrap URL for one `local` provider; ignored once `providers.json` exists                      |
| `LLAMA_API_KEY`                | unset                        | Optional bootstrap bearer credential, used only by the server and stored in the secret-bearing file            |
| `PROVIDER_TIMEOUT_MS`          | `120000`                     | Legacy/`local` bootstrap deadline (max `2147483647`); each file entry also sets `timeoutMs`                    |
| `PROVIDER_DISCOVERY_TTL_MS`    | `30000`                      | Per-provider discovery-cache TTL; stale-while-revalidate and manual refresh remain explicit                    |
| `DEFAULT_CONTEXT_TOKENS`       | `4096`                       | Fallback when config/discovery context length is absent or UNVERIFIED                                          |
| `MAX_OUTPUT_TOKENS`            | `2048`                       | `max_tokens` sent on each chat completion                                                                      |
| `ALLOW_PRIVATE_PROVIDER_HOSTS` | `true`                       | Allows local/private providers; `false` blocks loopback/RFC1918/unique-local/CGNAT; metadata is always blocked |
| `PROVIDER_HOST_ALLOWLIST`      | unset                        | Optional comma-separated hostnames/IPs; every resolved address is still checked at request time                |
| `GENERATION_TTL_MS`            | `3600000`                    | Terminal-only housekeeping retention (max `2147483647`; canonical Phase 2/6 setting)                           |
| `GENERATION_CAP`               | `100`                        | Maximum accepted records plus reversible reservations; full submissions return 409 without eviction            |
| `SSE_HEARTBEAT_MS`             | `15000`                      | Heartbeat interval, capped at the contract maximum                                                             |

### Provider configuration (Phase 5)

Provider configuration lives in `DATA_DIR/_system/providers.json`. The canonical
format is an array (a `{ "providers": [...] }` wrapper is also accepted). Every
entry requires `id`, `name`, `kind: "openai-compatible"`, `baseUrl`, `timeoutMs`,
and a `capabilities` object; `apiKey`, capability flags, and `contextTokens` are
optional as shown:

```json
[
  {
    "id": "local",
    "name": "Local",
    "kind": "openai-compatible",
    "baseUrl": "http://127.0.0.1:8080",
    "apiKey": "replace-with-the-local-secret",
    "timeoutMs": 120000,
    "capabilities": {
      "vision": false,
      "reasoning": false,
      "tools": false,
      "requestTokenCount": false
    }
  }
]
```

**This file contains plaintext provider secrets.** It is written with mode
`0600`; never commit it, expose it through an API, or share it in logs. Backups
of `data/` must be treated as secret because they include `providers.json` and
its API keys. API responses contain only non-sensitive provider/model DTOs.

- If the file is missing, startup atomically bootstraps one `local` entry from
  `LLAMA_BASE_URL`/`LLAMA_API_KEY`. If no legacy URL is set, it writes an empty
  authoritative array. Once the file exists—including when it is empty or
  malformed—environment variables are not used as a fallback.
- Entries are validated independently at load. Invalid, duplicate, or
  endpoint-rejected entries are disabled and logged without crashing startup or
  leaking secrets. Discovery is lazy, so an unreachable provider does not prevent
  startup. Edit the file and restart; admin editing routes/UI arrive in Phase 9.
- Model identity is the opaque pair `(providerId, modelId)`. Discovery has a
  per-provider TTL (`PROVIDER_DISCOVERY_TTL_MS`, default 30 seconds), explicit
  manual refresh, stale-while-revalidate, and last-good stale lists. A provider
  that never succeeds is `unavailable` with an empty list; a successful empty
  list is `ready`.
- Endpoints allow only HTTP(S), with no URL credentials, query, or fragment.
  `ALLOW_PRIVATE_PROVIDER_HOSTS` defaults to `true` for local llama.cpp;
  `PROVIDER_HOST_ALLOWLIST` optionally restricts hosts/IPs. Link-local and cloud
  metadata ranges are always blocked. Every request resolves and checks every
  DNS answer, pins a fresh connection to a checked address, and refuses redirects.

The server binds to loopback (`127.0.0.1`) only — ChatDS is local-first and
single-process.

### HTTP and SSE API

JSON routes use strict schemas that reject unknown fields. Errors use
`{ "error": { "code", "message", "details"? } }`; details never contain paths,
stacks, upstream bodies, or secrets.

#### Authentication, sessions, and authorization

Only `GET /api/health`, `POST /api/auth/login`, `POST /api/auth/register`, and
`GET /api/auth/session` are public. Every other implemented route requires a
valid server-side session; unknown routes remain canonical 404s.

- `POST /api/auth/login` with `{ "username", "password" }` sets the
  `chatds_session` cookie and returns the explicit session DTO. Login rotates
  the session identifier and CSRF token and revokes the previous token.
- `POST /api/auth/register` accepts the same body only when registration is
  open. It creates a non-admin active user but does not log that user in.
- `GET /api/auth/session` returns `authenticated | unauthenticated`; the client
  additionally uses `unknown` while bootstrapping. Authenticated responses
  include the public user and CSRF token.
- `POST /api/auth/logout` and `POST /api/auth/password` require authentication.
  Password change requires `{ "currentPassword", "newPassword" }`, revokes all
  old sessions, and returns one replacement session.

Usernames are case-insensitively unique and stored in normalized lowercase
form. Passwords are hashed with the maintained `argon2` library using Argon2id;
canonical `user.json` records and password hashes are never returned by API or
CLI DTOs. Session cookies are HttpOnly, SameSite=Lax, Path=/, and Secure in
production. Only SHA-256 token hashes name server-side session records. Absolute
and idle expiry, periodic expired-session cleanup, and canonical user reload on
every authenticated request are enforced. Role/disable changes revoke sessions
and take effect immediately; disabling a user also arbitrates active in-memory
generation cancellation/completion without creating Phase 6 durable artifacts.

Every protected state-changing route requires the session's `X-CSRF-Token`.
Login and registration require `Origin` to match the host or
`Sec-Fetch-Site: same-origin`. Conversation/generation identity comes only from
`req.auth`, never headers, query, body, or route parameters. Cross-user read,
write, delete, generation submit/observe/snapshot/cancel access returns 404.

Basic single-process auth limits are login 5 attempts/15 minutes per IP +
normalized username, registration 3/hour per IP, and password change 3/hour per
user. Exceeding a limit returns `429 RATE_LIMITED` with `Retry-After`; expired
windows are removed periodically and reset after their fixed window. These
in-memory limits reset on restart and do not cover generation or other routes.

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

- `GET /api/providers` requires authentication and returns
  `{ "providers": [{ "id", "name", "status", "capabilities", "capabilitySources" }] }`.
  It never returns `baseUrl`, `apiKey`, or other credentials.
- `GET /api/models` requires authentication and returns provider groups:
  `{ "providers": [{ "providerId", "providerName", "status", "stale", "models": [{ "id", "contextLength"? }] }] }`.
  Status is `ready`, `stale`, `unavailable`, or `disabled`; stale groups retain
  their last-good models, while never-successful providers have an empty list.
  Upstream-only fields are stripped. Embedders without a registry retain the
  legacy flat `{ "models": [...] }` response; an actually empty production
  registry returns `PROVIDER_UNAVAILABLE`.
- `POST /api/generations` accepts `{ "conversationId", "providerId"?, "model", "content" }`
  and returns `202` with exactly
  `{ "generationId", "userMessageId", "assistantMessageId" }`. `providerId` defaults
  to `local` only for Phase 3/4 compatibility; the Phase 5 client sends it explicitly.
  The legacy Phase 2 `{ "model", "messages" }` shape is not accepted by the
  production owner-scoped manager, and unknown fields are rejected.
- Admission holds the conversation lock through parent/active/pair validation,
  cap-queue revalidation, reversible reservation, durable user append, exact
  prompt assembly/truncation/budgeting, and in-memory acceptance. The pair is
  validated before cap queue/reservation/append, refreshed exactly once on a miss,
  and checked again immediately before dispatch. Model/provider errors take
  precedence over capacity. The server attempts `202` after lock release and only
  then starts provider work. A lost response does not cancel accepted work.
- Definitive pre-append failures use `details.persistence: "none"` and cause no
  cap or canonical-append side effect. This includes schema/body-parser errors,
  missing/malformed parents, `409 GENERATION_IN_PROGRESS`,
  `409 GENERATION_CAPACITY`, `PROVIDER_NOT_FOUND`, `MODEL_NOT_FOUND`,
  `ENDPOINT_NOT_ALLOWED`, and discovery failures. A full submission never evicts
  a victim. Post-acceptance invalidation sends no new external call and becomes
  guarded terminal `failed` with the actual safe error and preserved valid partial
  output—never a post-`202` HTTP 400.
- Initial budget exhaustion returns `422 CONTEXT_TOO_LARGE` before acceptance or
  provider call with `details: { "persistence": "user-appended", "userMessageId" }`.
  The user remains durable and unanswered; no assistant/tool block, accepted
  record, reservation, or generation terminal event is created.
- `GET /api/generations/:id` returns the explicit current-process snapshot;
  pair-aware snapshots add `providerId` and safe `error` fields.
  `POST /api/generations/:id/cancel` accepts an empty JSON body and waits for the
  canonical terminal disposition. `GET /api/generations/:id/stream` uses the
  required SSE headers and heartbeats; disconnect cleanup never cancels work.

Phase 3–5 snapshots, acceptance, cap reservations, and observation queues are
process-local and owner-scoped. There is no durable lost-`202` recovery, replay cursor,
`commitPending`, WAL, `evictedAt`, or `latestAttempt` in these phases.

#### Prompt assembly and minimal UI

Initial prompts come from canonical storage only: all system messages first,
then user/assistant bodies in order. Reasoning, empty assistants, and every
canonical tool block are omitted; omitted tools have zero prompt cost and are
never flattened into other messages or replayed, even when the provider or tool
capability changes. Live tool execution and live settings-write APIs are not
implemented through Phase 5.

The provider and budget share the exact request serializer. Request-level
counting requires explicit config `capabilities.requestTokenCount: true`, an
exact-body adapter, and verified Phase 5 evidence; generic tokenize/probe
evidence never qualifies. Absent, false, unknown, UNVERIFIED, missing-adapter,
and invalid-counter cases all use exactly
`ceil(UTF8ByteLength(exactSerializedRequestBody) / 3)`. Current live notes are
UNVERIFIED, so this fallback is mandatory. Context length comes only from
verified config/discovery records; otherwise the budget is
`DEFAULT_CONTEXT_TOKENS - MAX_OUTPUT_TOKENS`. The complete exact body is checked
before acceptance and again at dispatch. Only the oldest eligible non-system
history is dropped in memory.

The minimal UI supports login/open-registration/logout/own-password change and
conversation list/create/open/rename/delete/send, with canonical reload after
acceptance/terminal transitions. Its model selector groups by provider, shows
stale/unavailable/disabled states, and allows provider/model switching in the
middle of a conversation without rewriting history. One shared fetch wrapper supplies same-origin
credentials and mutation CSRF tokens; protected 401 responses return the client
to login. Private conversation UI is not rendered while auth state is `unknown`
or `unauthenticated`. Definite pre-append errors restore the draft for explicit
retry. Post-append and ambiguous outcomes block another send until explicit
conversation reopening; there is no automatic or one-click duplicate submission.
Phase 7 layout work and Phase 9 admin UI are not included.

The deterministic provider is an in-process test double, not evidence about a
live llama.cpp server. Live provider behavior remains **UNVERIFIED**; see
`docs/provider-notes.md`.

### Scripts

| Script               | What it does                                                             |
| -------------------- | ------------------------------------------------------------------------ |
| `dev`                | Run dev server + dev client together                                     |
| `dev:server`         | API server with Node watch reload (`node --watch --import tsx`)          |
| `dev:client`         | Vite dev client with `/api` proxy                                        |
| `build`              | Build client (Vite) and server (esbuild bundle) into `dist/`             |
| `start`              | Run the built server (`node dist/server/index.js`)                       |
| `preview`            | Serve the built client (Vite preview, `/api` proxied)                    |
| `test`               | Run the Vitest suite (server, shared, client)                            |
| `test:watch`         | Vitest in watch mode                                                     |
| `typecheck`          | Strict TypeScript check across all projects                              |
| `lint`               | ESLint 9 flat config                                                     |
| `format`             | Prettier write                                                           |
| `format:check`       | Prettier check (CI gate)                                                 |
| `probe:provider`     | Run the gated, sanitized live provider probe                             |
| `user:create`        | Create a user/admin; password only from interactive prompt or stdin      |
| `index:rebuild`      | Rebuild every account's derived index from canonical Markdown            |
| `verify:auth`        | Real CLI/login/conversation/SSE/isolation/logout/disabled-user check     |
| `verify:providers`   | Real auth + two providers + A→B/discovery/stale/SSRF check               |
| `verify:generation`  | Real in-process HTTP/SSE generation/reconnect/cancel check               |
| `verify:persistence` | Authenticated create/generate/restart/rebuild/corruption/delete check    |
| `verify`             | Production + auth + providers + generation/SSE + persistence + dev smoke |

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
npm run verify     # Production + auth + providers + generation/SSE + persistence + dev smoke
npm run verify:auth # Real CLI → login → conversation/SSE → isolation/logout/disable flow
npm run verify:providers # Real two-provider/A→B/discovery/stale/SSRF flow
npm run verify:persistence # Authenticated canonical restart/rebuild/corruption/delete flow
npm run index:rebuild      # Rebuild every account's derived index using configured DATA_DIR
npm run probe:provider     # Optional live probe; skipped when LLAMA_BASE_URL is unset
```

End-to-end Playwright tests are introduced in Phase 6; no Playwright project
dependency is added through Phase 5. Invariants INV-01…INV-19 and INV-29 are
covered by tests named with their invariant id; see
[ARCHITECTURE.md](ARCHITECTURE.md) for the mapping. Phase 4 tests enumerate the
actual protected/mutation route inventory, cross-user isolation, disabled and
revoked users, fixation rotation, absolute/idle expiry, role changes, open/closed
registration, concurrent username uniqueness, secret-free responses/logs, CLI
adoption/default behavior, request-derived identity source checks, CSRF failures,
cancellation/completion races, and rate-limit windows/`Retry-After`. Phase 5 adds
named pair-validation/cap-ordering/dispatch, discovery/cache, capability/counting,
SSRF/rebinding/redirect, secret non-exposure, and real two-provider verification.
Format tests
include fast-check properties and 2,341 exhaustive valid body models; phase
verification also runs the complete suite ten times to check for flakiness. The deterministic provider is an in-process HTTP test double, not
a claim about a live llama.cpp server. See [docs/provider-notes.md](docs/provider-notes.md)
for verified fixture behavior and every live item currently marked UNVERIFIED.

## CI

On `ubuntu-latest` and `windows-latest` (20-minute job timeout), every push and
pull request runs (`.github/workflows/ci.yml`): `format:check`, `lint`,
`typecheck`, `test`, `build`, `verify`, and
`npm audit --omit=dev --audit-level=high` (blocks on high/critical findings).
`verify` includes production, real CLI/login/conversation/SSE/second-user
isolation/logout/disabled-user verification, real HTTP/SSE
generation/disconnect/reconnect/cancel, authenticated canonical
persistence/restart/index-rebuild/hand-edit/malformed-isolation/delete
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
│   ├── user.json                    # Canonical account + Argon2id hash (confidential)
│   ├── chats/
│   │   ├── <conversation-uuid>.md         # Canonical conversation
│   │   ├── .<conversation-uuid>.deleting  # Durable deletion mark; never indexed
│   │   └── <conversation-uuid>.tools.json # Per-conversation tool settings
│   ├── attachments/<uuid>/          # File attachments (Phase 11)
│   └── index/
│       ├── chats.json               # Derived index (rebuildable)
│       └── chats.dirty              # Derived rebuild marker
└── _system/
    ├── users.index.json             # Derived normalized username → UUID map
    ├── sessions/<sha256>.json       # Disposable server-side session; hashed token name
    ├── generations/<uuid>.json      # Generation checkpoints (Phase 6; not implemented)
    ├── generations/<uuid>.wal.jsonl # fsynced output WAL (Phase 6; not implemented)
    ├── providers.json               # Canonical provider configuration + plaintext secrets (0600)
    ├── settings.json                # Admin settings (Phase 9)
    └── audit/                       # Admin audit log (Phase 9)
```

**Backup**: Back up the entire `data/` directory and treat it as confidential,
especially canonical `user.json` password hashes, disposable session records,
and **`_system/providers.json`, which contains plaintext provider API keys**.
Per-user `index/` directories and `_system/users.index.json` are derived and
optional in a backup because they can be rebuilt from canonical accounts and
Markdown; canonical accounts, Markdown, deletion marks, sidecars, and provider
configuration must be preserved. Sessions can be deleted to log everyone out.
Protect provider backups with the same care as the live secret-bearing file.

**Current durability and scope limits**:

- **Single process only.** In-process registry/conversation/cap/index/session
  queues and auth rate-limit windows are not multi-process or multi-host locks
  or shared counters. Do not run multiple writers against one `DATA_DIR`;
  rate-limit state resets on restart. Login refreshes/validates the derived
  username map, but this is not support for multi-process deployment.
- Canonical writes use a same-directory temp file, file `fsync`, rename, and
  parent-directory `fsync` where supported. Recognized old temp files are
  removed at startup; known or uncertain cleanup/inventory failures abort before
  requests. POSIX directories/files are `0700`/`0600`.
- Default account creation leaves Phase 3 data untouched and unowned;
  `--adopt-local-data` is the only path that assigns the configured legacy UUID.
  Session absolute/idle expiry and revocation are enforced on every request;
  expired records are cleaned periodically. Session records are disposable,
  not an audit log.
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
- Registered specification decisions, including canonical `GENERATION_TTL_MS` and INV-30/31 registration, are recorded in `ARCHITECTURE.md`. Live llama.cpp behavior remains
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

Phases 1–5 currently provide canonical errors, strict request validation,
explicit DTOs, loopback-only binding, structured log redaction, server-only
provider credentials, normalized provider failures, authoritative provider/model
pairs, SSRF-guarded transport, SSE observation that does not cancel on
disconnect, centralized safe paths, and fail-closed canonical deletion. Phase 4 adds canonical per-user accounts, validated case-insensitive
unique usernames, Argon2id via the maintained `argon2` dependency, hashed
server-side session tokens, secure cookie flags, absolute/idle expiry,
login/password rotation, logout, own-password change with current-password
verification, immediate role/disable revocation, and canonical user reload on
every authenticated request. Production identity comes only from server-side
session state; ownership is enforced at storage/service boundaries and
cross-user access returns 404.

Every protected mutation requires the synchronizer CSRF token; login/register
also enforce Origin or Sec-Fetch-Site checks. Basic in-memory auth rate limits
return `429 RATE_LIMITED` and `Retry-After`. Tests enumerate the real route
inventory so future routes cannot omit auth/CSRF, and check that password
hashes, raw session tokens, CSRF secrets, and provider credentials do not appear
in responses or logs.

Phase 5 validates provider URLs at config load and again at request time, checks
every resolved DNS answer, pins fresh connections to checked addresses, enforces
private-host/allowlist policy, always blocks link-local/cloud metadata targets,
and refuses redirects. These controls apply to discovery and chat traffic; safe
`ENDPOINT_NOT_ALLOWED`, `PROVIDER_ERROR`, and `PROVIDER_TIMEOUT` mappings do not
expose URLs, credentials, or upstream bodies.

The following features are **planned, not yet implemented**:

- Admin user-management UI/routes, email reset/verification, and OAuth
- Durable generation checkpoints/WAL/replay/recovery (Phase 6)
- Content sniffing for file uploads (Phase 11)
- Strict CSP headers, comprehensive security hardening, and non-auth/generation
  rate limiting (Phase 12)

The Phase 4 auth limits are deliberately basic, fixed-window, single-process
controls; they reset on restart and are not a distributed abuse-prevention
system. Live llama.cpp behavior remains **UNVERIFIED**.

See [Phase 12](.Phases/phase-12-security-hardening.md) for the complete
security-hardening checklist and the earlier phase prompts for their scoped
security deliverables.

## License

MIT — see [LICENSE](LICENSE).
