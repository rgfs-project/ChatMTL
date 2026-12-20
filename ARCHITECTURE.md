# ChatDS Architecture

> This document is updated at the end of each phase. It maps invariants to their enforcement location and test coverage.

## Status

**Current phase**: Phase 1 — Foundation (complete)
**Next phase**: Phase 2 — LLM integration (llama.cpp chat)

---

## System Overview

ChatDS is a self-hosted, multi-user chat application with:

- **Canonical Markdown storage** — Conversations are human-readable Markdown files
- **Server-owned generation** — The server manages LLM lifecycle, not the browser
- **Multi-provider support** — llama.cpp, OpenAI-compatible APIs
- **Single-process deployment** — No distributed coordination required

See `.Phases/00-contracts.md` for the authoritative specification.

---

## Storage Layout

```
data/
├── <user-uuid>/
│   ├── user.json                    # Account record (Phase 4)
│   ├── chats/<conversation-uuid>.md # Canonical conversations (Phase 3)
│   ├── attachments/<uuid>/          # File attachments (Phase 11)
│   │   ├── blob
│   │   └── meta.json
│   └── index/chats.json             # Derived index (Phase 3)
└── _system/
    ├── users.index.json             # Username → UUID map (Phase 4)
    ├── sessions/<sha256>.json       # Server-side sessions (Phase 4)
    ├── generations/<uuid>.json      # Generation checkpoints (Phase 6)
    ├── providers.json               # Provider config + secrets (Phase 5)
    ├── settings.json                # Admin settings (Phase 9)
    └── audit/<yyyy-mm>.jsonl        # Admin audit log (Phase 9)
```

**Status**: N/A until Phase 3

---

## Conversation Format

**Format version**: 1 (frozen after Phase 3)

Conversations are Markdown files with:

- YAML front matter: `formatVersion`, `title`, `createdAt`, `updatedAt`
- HTML comment delimiters: `<!-- cc:type id=... -->`
- Block types: `system`, `user`, `reasoning`, `assistant`

**Status**: N/A until Phase 3

See contracts §3 for the complete specification.

---

## API Conventions

- JSON only (except SSE and attachments)
- Strict request validation (Zod), unknown fields rejected
- Explicit response DTOs
- Canonical error contract
- Cross-user access → 404

**Status**: Established in Phase 1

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

See contracts §5 for details.

---

## Generation Lifecycle

**Status**: N/A until Phase 2

States: `pending → streaming → (completed | cancelled | failed | timed_out | interrupted)`

See contracts §4 and Phase 2/6 prompts.

---

## Authentication & Authorization

**Status**: N/A until Phase 4

- Argon2id password hashing
- Server-side sessions (SHA-256 hashed tokens)
- CSRF synchronizer tokens
- Cross-user access → 404

See contracts §6 and Phase 4 prompt.

---

## Provider Architecture

**Status**: N/A until Phase 2 (single provider), Phase 5 (multi-provider)

- Provider abstraction: list models, stream chat, cancel
- Model key: `(providerId, modelId)`
- SSRF protection: scheme allowlist, DNS pinning, private IP blocking

See Phase 5 prompt.

---

## Security

**Status**: N/A until Phase 12

See Phase 12 prompt for the complete security checklist.

---

## Invariant Register

Each invariant is enforced in code and covered by at least one test. Tests name the invariant id in their title.

| ID     | Invariant                                             | Phase | Enforcement                                                                                                                              | Test File(s)                                                                                         |
| ------ | ----------------------------------------------------- | ----- | ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| INV-01 | Canonical error contract; unhandled → INTERNAL        | 1     | `shared/src/errors.ts`, `server/src/middleware/error-handler.ts`, `server/src/middleware/not-found.ts`, `server/src/errors/app-error.ts` | `server/src/middleware/error-handler.test.ts`, `server/src/app.test.ts`, `shared/src/errors.test.ts` |
| INV-02 | Request schema validation; unknown fields rejected    | 1     | `server/src/validation.ts` (`strictObject` + `validateBody`)                                                                             | `server/src/validation.test.ts`                                                                      |
| INV-03 | Explicit DTOs; no secrets in responses                | 1     | `shared/src/health.ts`, `shared/src/errors.ts` (explicit DTO builders); `server/src/routes/health.ts`                                    | `server/src/routes/health.test.ts`, `shared/src/health.test.ts`, `shared/src/errors.test.ts`         |
| INV-04 | Provider credentials never reach browser              | 2     | Pending                                                                                                                                  | Pending                                                                                              |
| INV-05 | Generation reaches exactly one terminal state         | 2     | Pending                                                                                                                                  | Pending                                                                                              |
| INV-06 | SSE disconnect never cancels generation               | 2     | Pending                                                                                                                                  | Pending                                                                                              |
| INV-07 | Assistant message written exactly once                | 3     | Pending                                                                                                                                  | Pending                                                                                              |
| INV-08 | User message durable before 202                       | 3     | Pending                                                                                                                                  | Pending                                                                                              |
| INV-09 | formatVersion: 1 round-trips exactly                  | 3     | Pending                                                                                                                                  | Pending                                                                                              |
| INV-10 | Malformed conversations never modified                | 3     | Pending                                                                                                                                  | Pending                                                                                              |
| INV-11 | Index is derived: deleting it loses nothing           | 3     | Pending                                                                                                                                  | Pending                                                                                              |
| INV-12 | No request-controlled paths; all inside DATA_DIR      | 3     | Pending                                                                                                                                  | Pending                                                                                              |
| INV-13 | At most one non-terminal generation per conversation  | 3     | Pending                                                                                                                                  | Pending                                                                                              |
| INV-14 | Identity from server-side state only                  | 3     | Pending                                                                                                                                  | Pending                                                                                              |
| INV-15 | Cross-user access → 404                               | 4     | Pending                                                                                                                                  | Pending                                                                                              |
| INV-16 | CSRF token on state-changing routes                   | 4     | Pending                                                                                                                                  | Pending                                                                                              |
| INV-17 | Privilege reduction revokes sessions                  | 4     | Pending                                                                                                                                  | Pending                                                                                              |
| INV-18 | Only validated (providerId, modelId) sent to provider | 5     | Pending                                                                                                                                  | Pending                                                                                              |
| INV-19 | SSRF validation on every provider request             | 5     | Pending                                                                                                                                  | Pending                                                                                              |
| INV-20 | SSE replay never silently skips; resync on gap        | 6     | Pending                                                                                                                                  | Pending                                                                                              |
| INV-21 | Restart finalizes non-terminal generations            | 6     | Pending                                                                                                                                  | Pending                                                                                              |
| INV-22 | Rendered Markdown never executes script/HTML          | 7     | Pending                                                                                                                                  | Pending                                                                                              |
| INV-23 | Stale response never overwrites newer state           | 8     | Pending                                                                                                                                  | Pending                                                                                              |
| INV-24 | Admin auth enforced server-side                       | 9     | Pending                                                                                                                                  | Pending                                                                                              |
| INV-25 | Secrets are write-only                                | 9     | Pending                                                                                                                                  | Pending                                                                                              |
| INV-26 | Always at least one active admin                      | 9     | Pending                                                                                                                                  | Pending                                                                                              |
| INV-27 | Attachment bytes never served as executable           | 11    | Pending                                                                                                                                  | Pending                                                                                              |
| INV-28 | Attachment paths never derive from filename           | 11    | Pending                                                                                                                                  | Pending                                                                                              |
| INV-29 | Auth endpoints are rate-limited                       | 4     | Pending                                                                                                                                  | Pending                                                                                              |
| INV-30 | Focus is managed on route/overlay changes             | 7     | Pending                                                                                                                                  | Pending                                                                                              |
| INV-31 | Reduced motion fully stops non-essential animation    | 6     | Pending                                                                                                                                  | Pending                                                                                              |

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

### Post-phase review bugfix addendum

- The health UI now keeps polite status and assertive alert containers mounted
  while only their content changes. Network, HTTP, and malformed-response
  failures have distinct, safe recovery copy. The pre-paint script honors
  stored light/dark/system theme preferences, meta text uses the sans stack without a margin
  `!important`, and contrast tests cover all text/surface token pairs plus
  focus indicators.
- At `c79e951`, `dev:server` changed from `tsx watch` to
  `node --watch --import tsx`. That commit's record reports manual Windows
  verification in direct and `concurrently` contexts, including proxy and
  reload behavior; README now describes the actual command. The automated
  `verify` script still exercises only the built production entry point.
- A `dev:server` smoke leg and Windows CI job remain deferred. Node core cannot
  guarantee Windows process-tree cleanup through the npm/cmd/watch chain:
  `taskkill /T /F` is best-effort if an intermediate exits, so adding the check
  could orphan processes. Graceful signal assertions remain POSIX-only; no
  real POSIX-signal behavior is claimed on Windows. Real screen-reader
  behavior also remains unverified.

### Specification discrepancies (left for specification owners)

- Contracts §8 registers INV-01 through INV-28, while `VIBE.md` and the
  invariant table above mention INV-29 through INV-31. Phase 4 also uses
  INV-29 and `RATE_LIMITED`, although the contracts introduce that code in
  Phase 12 and do not register INV-29.
- `PLAN.md` describes 14 core phases plus five proposed extensions, but
  `.Phases/` contains 17 phase prompts. README now reflects the actual prompt
  inventory; `PLAN.md` was inspected and not silently rewritten.
- Contracts §3.4 defines only four conversation block types for
  `formatVersion: 1`, while the Phase 16 and Phase 17 prompts require a `tool`
  block. No format or authoritative contract was changed in this bugfix.
