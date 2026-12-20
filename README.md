# ChatDS

A self-hosted, multi-user chat application with canonical Markdown storage, multi-provider LLM support, and a privacy-first architecture.

> **Status**: Phase 1 (Foundation) is complete — toolchain, validated configuration, canonical error contract, strict validation/DTO conventions, structured redacting logs, `GET /api/health`, health UI, verification tooling, and CI. Only Phase 1 is implemented; Phases 2–17 are planned. See [Development Phases](#development-phases).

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
    ├── App.tsx             # Health page: loading / error / result states
    ├── api/health.ts       # Typed GET /api/health client
    └── styles.css          # Flat design tokens, light/dark (docs/DESIGN.md)
server/                     # Node 22 + Express 5 + TypeScript backend
└── src/
    ├── index.ts            # Boot: config → logger → app → listen (loopback)
    ├── app.ts              # Express wiring: JSON limit → routes → 404 → errors
    ├── config.ts           # Environment validated once at boot (fail fast)
    ├── logger.ts           # Structured JSON logs with secret redaction
    ├── validation.ts       # Strict Zod bodies; unknown fields rejected
    ├── shutdown.ts         # Graceful SIGINT/SIGTERM shutdown
    ├── errors/app-error.ts # AppError → canonical status/code/details
    ├── middleware/         # Canonical error handler + 404 handler
    └── routes/health.ts    # GET /api/health → { status: "ok", version }
shared/                     # Shared types/DTOs via the @shared/* alias
└── src/
    ├── errors.ts           # ErrorCode (Phase 1 codes) + canonical error DTO
    ├── health.ts           # HealthResponse DTO + builder + runtime guard
    └── version.ts          # APP_VERSION (test-locked to package.json)
scripts/
├── verify.mjs              # Build + production smoke test (ephemeral port)
├── verify-dev-server.mjs   # Direct dev:server startup/HTTP smoke + cleanup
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

The project has 17 phase prompts, each building on the previous. Only Phase 1
is complete; the remaining phases are planned:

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
the client URL to see the health page.

### Configuration

One module (`server/src/config.ts`) validates the environment once at boot and
fails fast with a clear message. Supported variables (see `.env.example`):

| Variable    | Default       | Meaning                                                 |
| ----------- | ------------- | ------------------------------------------------------- |
| `PORT`      | `3000`        | HTTP port (`0` = ephemeral, used by `verify`)           |
| `DATA_DIR`  | `./data`      | Root of all persistent state (boundary only in Phase 1) |
| `NODE_ENV`  | `development` | `development` \| `test` \| `production`                 |
| `LOG_LEVEL` | `info`        | `debug` \| `info` \| `warn` \| `error`                  |

The server binds to loopback (`127.0.0.1`) only — ChatDS is local-first and
single-process.

### Scripts

| Script         | What it does                                                    |
| -------------- | --------------------------------------------------------------- |
| `dev`          | Run dev server + dev client together                            |
| `dev:server`   | API server with Node watch reload (`node --watch --import tsx`) |
| `dev:client`   | Vite dev client with `/api` proxy                               |
| `build`        | Build client (Vite) and server (esbuild bundle) into `dist/`    |
| `start`        | Run the built server (`node dist/server/index.js`)              |
| `preview`      | Serve the built client (Vite preview, `/api` proxied)           |
| `test`         | Run the Vitest suite (server, shared, client)                   |
| `test:watch`   | Vitest in watch mode                                            |
| `typecheck`    | Strict TypeScript check across all projects                     |
| `lint`         | ESLint 9 flat config                                            |
| `format`       | Prettier write                                                  |
| `format:check` | Prettier check (CI gate)                                        |
| `verify`       | Build + production and direct `dev:server` smoke tests          |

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
npm test           # Unit + HTTP (Supertest) + client (jsdom) tests
npm run test:watch # Watch mode
npm run verify     # Production smoke + direct dev:server startup/HTTP smoke
```

End-to-end Playwright tests are introduced in Phase 6. Invariants INV-01…INV-03
are covered by tests named with their invariant id; see
[ARCHITECTURE.md](ARCHITECTURE.md) for the mapping.

## CI

On `ubuntu-latest` and `windows-latest` (20-minute job timeout), every push and
pull request runs (`.github/workflows/ci.yml`): `format:check`, `lint`,
`typecheck`, `test`, `build`, `verify`, and
`npm audit --omit=dev --audit-level=high` (blocks on high/critical findings).
`verify` includes production and direct `dev:server` startup/HTTP smoke tests;
it does not assert `concurrently`, proxy interaction, or watch reload. See the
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
│   ├── chats/<conversation-uuid>.md # Canonical conversations
│   ├── attachments/<uuid>/          # File attachments
│   └── index/chats.json             # Derived index (rebuildable)
└── _system/
    ├── users.index.json             # Username → UUID map
    ├── sessions/                    # Server-side sessions
    ├── providers.json               # Provider configuration (contains secrets)
    ├── settings.json                # Admin settings
    └── audit/                       # Admin audit log
```

**Backup**: Back up the entire `data/` directory. The `index/` subdirectory is derived and can be rebuilt.

**Phase 1 note**: `data/` exists as the persistent boundary (with `.gitkeep`);
nothing writes to it yet. Storage arrives in Phase 3.

## Documentation

- [PLAN.md](PLAN.md) — Implementation strategy and phase overview
- [docs/DESIGN.md](docs/DESIGN.md) — Design decisions and visual direction
- [docs/GAP-ANALYSIS.md](docs/GAP-ANALYSIS.md) — Gap analysis from multi-skill review
- [docs/SKILL-ANALYSIS.md](docs/SKILL-ANALYSIS.md) — Complete 12-skill analysis findings
- [docs/research/unsloth-web-search-findings.md](docs/research/unsloth-web-search-findings.md) — Web search research
- [VIBE.md](VIBE.md) — Guidance for AI-assisted development
- [.Phases/00-contracts.md](.Phases/00-contracts.md) — Authoritative system specification
- [.Phases/README.md](.Phases/README.md) — Phase prompt usage guide

## Security

Phase 1 currently provides canonical errors, strict request validation,
loopback-only binding, and structured log redaction. The following features
are **planned, not yet implemented**:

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
