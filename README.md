# ChatDS

A self-hosted, multi-user chat application with canonical Markdown storage, multi-provider LLM support, and a privacy-first architecture.

> **Status**: Phases 1–2 are complete — foundation plus the server-owned llama.cpp provider, in-memory generation lifecycle, SSE observation, and minimal chat UI. Phase 3/6 specification revision 10 is in independent verification; no Phase 3 implementation has started. Phases 3–17 remain planned. See [Development Phases](#development-phases).

## Overview

ChatDS is built on the principle that **the workspace belongs to the user**. Conversations are stored as human-readable Markdown files, the model/provider is replaceable, and all persistent state lives under a single `data/` directory that you control.

### Key Principles

- **Markdown is canonical** — Conversations are stored as structured Markdown files you can read, edit, and back up
- **Server-owned generation** — The server manages the LLM lifecycle; the browser is a thin client
- **Local-first** — Single-process, single-host deployment with no cloud dependencies
- **Multi-user** — Isolated per-user data directories with authentication and authorization
- **Provider-agnostic** — Support for llama.cpp, OpenAI-compatible APIs, and more

## Tech Stack

- **Frontend**: React 19 + TypeScript + Vite
- **Backend**: Node 22 + Express 5 + TypeScript
- **Storage**: Filesystem (Markdown + JSON)
- **Streaming**: Server-Sent Events (SSE)
- **Testing**: Vitest, Supertest, Playwright

## Project Structure

```
client/                     # React 19 + TypeScript + Vite frontend
├── index.html              # Pre-paint color-scheme script (docs/DESIGN.md §8)
└── src/
    ├── main.tsx            # Entry point (React StrictMode)
    ├── App.tsx             # Chat + retained health status layout
    ├── GenerationPanel.tsx # Model selector, composer, stream/reasoning/cancel UI
    ├── HealthStatus.tsx    # Phase 1 loading / error / result behavior
    ├── api/                # Typed health, model, generation, and SSE DTO clients
    └── styles.css          # Flat design tokens, light/dark (docs/DESIGN.md)
server/                     # Node 22 + Express 5 + TypeScript backend
└── src/
    ├── index.ts            # Boot: config → provider → generation manager → listen
    ├── app.ts              # Express wiring: JSON limit → routes → 404 → errors
    ├── config.ts           # Environment validated once at boot (fail fast)
    ├── logger.ts           # Structured JSON logs with secret redaction
    ├── validation.ts       # Strict Zod bodies; unknown fields rejected
    ├── shutdown.ts         # Graceful SIGINT/SIGTERM shutdown
    ├── errors/app-error.ts # AppError → canonical status/code/details
    ├── middleware/         # Canonical error handler + 404 handler
    ├── providers/          # Minimal Provider interface + llama.cpp HTTP/SSE adapter
    ├── generations/        # Guarded in-memory state machine and bounded retention
    ├── routes/             # Health, models, generation snapshot/cancel/stream routes
    └── testing/            # Deterministic in-process HTTP provider and SSE reader
shared/                     # Shared types/DTOs via the @shared/* alias
└── src/
    ├── errors.ts           # Phase 1–2 ErrorCode + canonical error DTO
    ├── generation.ts       # Explicit model/generation DTOs + runtime guards
    ├── health.ts           # HealthResponse DTO + builder + runtime guard
    └── version.ts          # APP_VERSION (test-locked to package.json)
scripts/
├── verify.mjs              # Build + production smoke test (ephemeral port)
├── verify-generation.ts    # Real HTTP/SSE generation, reconnect, cancel verification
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

The project has 17 phase prompts, each building on the previous. Phases 1–2
are complete; the remaining phases are planned:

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
the client URL to use the minimal chat panel and retained health status. Set
`LLAMA_BASE_URL` to a llama.cpp server root (for example
`http://127.0.0.1:8080`) before starting generation; without it, health and
the UI still boot but model/generation routes return `PROVIDER_UNAVAILABLE`.

### Configuration

One module (`server/src/config.ts`) validates the environment once at boot and
fails fast with a clear message. Supported variables (see `.env.example`):

| Variable                 | Default       | Meaning                                                                                                                                  |
| ------------------------ | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                   | `3000`        | HTTP port (`0` = ephemeral, used by `verify`)                                                                                            |
| `DATA_DIR`               | `./data`      | Persistent boundary; no writes until Phase 3                                                                                             |
| `NODE_ENV`               | `development` | `development` \| `test` \| `production`                                                                                                  |
| `LOG_LEVEL`              | `info`        | `debug` \| `info` \| `warn` \| `error`                                                                                                   |
| `LLAMA_BASE_URL`         | unset         | llama.cpp server root; enables the server-side provider                                                                                  |
| `LLAMA_API_KEY`          | unset         | Optional bearer credential, used only by the server                                                                                      |
| `PROVIDER_TIMEOUT_MS`    | `120000`      | Upstream and generation deadline (max `2147483647`)                                                                                      |
| `DEFAULT_CONTEXT_TOKENS` | `4096`        | Validated fallback for Phase 3 prompt budgeting                                                                                          |
| `MAX_OUTPUT_TOKENS`      | `2048`        | `max_tokens` sent on each chat completion                                                                                                |
| `GENERATION_TTL_MS`      | `3600000`     | Terminal in-memory generation retention (max `2147483647`; Phase 6 prompt names this `GENERATION_RETENTION_MS` — resolve before Phase 6) |
| `GENERATION_CAP`         | `100`         | Maximum retained in-memory generations                                                                                                   |
| `SSE_HEARTBEAT_MS`       | `15000`       | Heartbeat interval, capped at the contract maximum                                                                                       |

The server binds to loopback (`127.0.0.1`) only — ChatDS is local-first and
single-process.

### Phase 2 HTTP and SSE API

- `GET /api/models` → `{ "models": [{ "id", "contextLength"? }] }`; discovery is
  server-side and upstream-only fields are stripped.
- `POST /api/generations` with `{ "model", "messages" }` → `202` with exactly
  `{ "generationId", "assistantMessageId" }`. Messages contain only `role`
  (`system`, `user`, or `assistant`) and `content`; unknown fields are rejected.
- `GET /api/generations/:id` → an explicit snapshot containing ids, model,
  `state`, `content`, `reasoning`, and `terminalStatus`.
- `POST /api/generations/:id/cancel` → the current snapshot; cancellation is
  idempotent and late provider chunks are dropped. A legitimately empty body
  is accepted; any supplied body must be valid JSON with no unknown fields —
  unparsed bodies (e.g. `text/plain`) are rejected with `VALIDATION`.
- `GET /api/generations/:id/stream` → SSE with `Content-Type: text/event-stream`,
  `Cache-Control: no-cache`, `X-Accel-Buffering: no`, no compression, numeric
  increasing ids (legacy Phase 2 behavior; the Phase 6 target reserves 0 for
  no-event and starts real ids at 1), and `: ping` heartbeats at least every 15 seconds.

The first SSE event is always `snapshot`; live `content` and `reasoning` events
carry `{ "delta" }`, and `terminal` carries the final snapshot. Reconnecting
gets a fresh snapshot followed by live events. Phase 2 intentionally has no
replay buffer or `Last-Event-ID` resume guarantee (Phase 6 adds those). Closing
or reloading an SSE connection only removes an observer; it never cancels the
server-owned generation. Terminal records expire after `GENERATION_TTL_MS` and
the cap evicts oldest terminal records first; if all records are active, the
oldest is cancelled through the same guarded transition before eviction. **This is
legacy implemented Phase 2 behavior only.** The revision 10 target forbids active
cancellation: submissions use reversible reservations and return `GENERATION_CAPACITY`
at cap without synchronous eviction; independent housekeeping evicts terminal records
only, by `(terminalAt, generationId UUID lexicographic ascending)`.

The minimal UI keeps the model selector and composer keyboard accessible,
uses a separate collapsed reasoning `<details>` area, provides Send/Cancel/
Reconnect buttons with 44px minimum targets (aria-disabled with action guards,
so keyboard focus is never dropped), and exposes polite status and assertive
error live regions. The composer stays editable while a generation runs
(submission is guarded, so Enter keeps focus); a definitively rejected send is
marked not-sent and retried in one click, while a lost/invalid response is
marked send-unconfirmed and requires informed reconciliation before any retry
(the server may have accepted it). Pre-persistence rejections are excluded from
history; any persisted user message remains canonical. From Phase 6,
automatic association requires authoritative attempt ids from the same/previous
`202` or definite error response; otherwise explicit user confirmation is required,
and `latestAttempt`/`lastSubmission` alone never proves identity across sessions.
Complete canonical groups determine actual status after eviction; ambiguous
no-group cases show `unknown`. Post-append 422/known-500 responses reconcile their
exact `userMessageId` without automatic or one-click duplication. A fatally closed stream (e.g. HTTP 404 for an
evicted generation) is verified and forgotten in Phase 2; Phase 6 instead resyncs
canonical conversation state by `assistantMessageId`, preserving canonical complete
status and showing status unknown when no block matches. A failed verification shows
an explicit status-unknown line; transient restore/model failures offer direct
retry with model-specific copy. It uses the existing flat tokens and reduced-
motion rule; Phase 2 adds no shimmer or auto-scroll animation. Built-client
Chromium flows were exercised with preinstalled external Playwright (generate,
stream, reasoning, reload, forced disconnect/manual reconnect, completion,
keyboard send, and cancel with late release). No Playwright dependency was added.
Real screen-reader and other assistive-technology behavior remains unverified;
Playwright-backed project E2E is Phase 6.

### Scripts

| Script              | What it does                                                        |
| ------------------- | ------------------------------------------------------------------- |
| `dev`               | Run dev server + dev client together                                |
| `dev:server`        | API server with Node watch reload (`node --watch --import tsx`)     |
| `dev:client`        | Vite dev client with `/api` proxy                                   |
| `build`             | Build client (Vite) and server (esbuild bundle) into `dist/`        |
| `start`             | Run the built server (`node dist/server/index.js`)                  |
| `preview`           | Serve the built client (Vite preview, `/api` proxied)               |
| `test`              | Run the Vitest suite (server, shared, client)                       |
| `test:watch`        | Vitest in watch mode                                                |
| `typecheck`         | Strict TypeScript check across all projects                         |
| `lint`              | ESLint 9 flat config                                                |
| `format`            | Prettier write                                                      |
| `format:check`      | Prettier check (CI gate)                                            |
| `probe:provider`    | Run the gated, sanitized live provider probe                        |
| `verify:generation` | Real in-process HTTP/SSE generation/reconnect/cancel check          |
| `verify`            | Build + production, generation/SSE, and identity-verified dev smoke |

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
npm run verify     # Production + real generation/SSE + direct dev:server smoke
npm run probe:provider # Optional live probe; skipped when LLAMA_BASE_URL is unset
```

End-to-end Playwright tests are introduced in Phase 6; no Playwright project
dependency is added in Phase 2. Invariants INV-01…INV-06 are covered by tests
named with their invariant id; see [ARCHITECTURE.md](ARCHITECTURE.md) for the
mapping. The deterministic provider is an in-process HTTP test double, not a
claim about a live llama.cpp server. See [docs/provider-notes.md](docs/provider-notes.md)
for verified fixture behavior and every live item currently marked UNVERIFIED.

## CI

On `ubuntu-latest` and `windows-latest` (20-minute job timeout), every push and
pull request runs (`.github/workflows/ci.yml`): `format:check`, `lint`,
`typecheck`, `test`, `build`, `verify`, and
`npm audit --omit=dev --audit-level=high` (blocks on high/critical findings).
`verify` includes production, real HTTP/SSE generation/disconnect/reconnect/cancel,
and direct `dev:server` startup/HTTP smoke tests; it does not assert
`concurrently`, proxy interaction, or watch reload. See the
post-phase verification addendum in [ARCHITECTURE.md](ARCHITECTURE.md) for
cleanup boundaries and residual limits. `.github/workflows/codeql.yml` runs
CodeQL analysis for JavaScript/TypeScript, and `.github/dependabot.yml` opens
weekly, grouped dependency PRs (production vs development).

## Data Storage

All persistent state lives under `data/`:

```
data/
├── <user-uuid>/
│   ├── user.json                    # Account record
│   ├── chats/
│   │   ├── <conversation-uuid>.md         # Canonical conversation
│   │   ├── .<conversation-uuid>.deleting  # Durable deletion mark; never indexed
│   │   └── <conversation-uuid>.tools.json # Per-conversation tool settings
│   ├── attachments/<uuid>/          # File attachments
│   └── index/chats.json             # Derived index (rebuildable)
└── _system/
    ├── users.index.json             # Username → UUID map
    ├── sessions/                    # Server-side sessions
    ├── generations/<uuid>.json      # Generation checkpoints (Phase 6)
    ├── generations/<uuid>.wal.jsonl # fsynced output WAL (Phase 6)
    ├── providers.json               # Provider configuration (contains secrets)
    ├── settings.json                # Admin settings
    └── audit/                       # Admin audit log
```

**Backup**: Back up the entire `data/` directory. The `index/` subdirectory is derived and can be rebuilt.

**Phase 2 note**: `data/` remains the persistent boundary (with `.gitkeep`);
Phase 2 generations are deliberately in memory and nothing is written to it.
Canonical Markdown storage arrives in Phase 3. Losing the process loses these
disposable generation records, not user conversations.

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

Phases 1–2 currently provide canonical errors, strict request validation,
explicit DTOs, loopback-only binding, structured log redaction, server-only
provider credentials, normalized provider failures, and SSE observation that
does not cancel on disconnect. The following features are **planned, not yet
implemented**:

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
