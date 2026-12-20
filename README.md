# ChatDS

A self-hosted, multi-user chat application with canonical Markdown storage, multi-provider LLM support, and a privacy-first architecture.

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
└── instructions.md         # Additional UI behavior specifications
```

## Development Phases

The project is implemented in 14 phases, each building on the previous:

| Phase | Focus | Key Deliverables |
|-------|-------|------------------|
| 1 | Foundation | Project setup, CI, error handling, health endpoint |
| 2 | LLM Integration | llama.cpp provider, SSE streaming, generation lifecycle |
| 3 | Persistence | Markdown storage, conversation index, atomic writes |
| 4 | Auth | Multi-user, sessions, CSRF, authorization |
| 5 | Providers | Multi-provider support, model discovery, SSRF protection |
| 6 | Streaming | Replay, reconnection, checkpoints, restart recovery |
| 7 | Core UI | Chat interface, Markdown rendering, scroll management |
| 8 | State | Client state, optimistic updates, request lifecycle |
| 9 | Admin | User management, provider config, audit log |
| 10 | Mobile | Responsive layout, touch interactions |
| 11 | Uploads | File attachments, image support, quotas |
| 12 | Security | Rate limiting, CSP, security hardening |
| 13 | Testing | Invariant audit, E2E coverage, clean-checkout proof |
| 14 | Polish | Design tokens, themes, accessibility (WCAG 2.2 AA) |

## Getting Started

### Prerequisites

- Node.js 22+
- npm 10+

### Installation

```bash
npm ci
cp .env.example .env
npm run dev
```

### Building

```bash
npm run build
npm start
```

### Testing

```bash
npm test           # Unit + integration tests
npm run test:e2e   # End-to-end tests (from Phase 6)
npm run verify     # Full verification suite
```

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

- Passwords hashed with Argon2id
- Session tokens hashed at rest (SHA-256)
- CSRF protection on all state-changing routes
- SSRF protection for provider endpoints
- Content sniffing for file uploads
- Strict CSP headers
- Rate limiting on auth and generation endpoints

See [Phase 12](.Phases/phase-12-security-hardening.md) for the complete security checklist.

## License

[Add your license here]
