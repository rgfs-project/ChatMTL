# Phase 9 — Admin Dashboard

Read `VIBE.md`, `.Phases/00-contracts.md`, and `ARCHITECTURE.md`. Follow the workflow in contracts §10.

## Goal

Authorized administrative management of users, providers, models, and settings, with authorization enforced on the server.

## In scope

### Users

- List and view (DTO: id, username, role, status, createdAt, conversation count). Never `passwordHash`.
- **Create a user** (needed because registration defaults to closed), with an admin-set initial password.
- **Set a new password** for a user. Revokes all their sessions.
- Change role and status. Any reduction (admin → user, active → disabled) revokes all their sessions and cancels their active generations (INV-17).
- Last-admin protection: you can't demote, disable, or delete the last active admin, including yourself (`LAST_ADMIN`, INV-26).
- Delete a user: revokes sessions and marks affected conversations deleted before removal. Only two live orderings exist: mark before the terminal barrier → deletion wins, generations/tools are cancelled/aborted through their required `AbortSignal`, no new external call or append occurs, and connected observers receive the actual final cancellation/no-write disposition once; barrier + terminal enqueue before mark → the committed outcome drains unchanged without a second event only in the surviving process. A crash with a mark before terminal enqueue is a separate startup case: read-only associated checkpoint/outcome/recoveryIntent schema and abort-condition validation occurs first, then deletion wins without append, disposable records are swept WAL-first/checkpoint-last, and subsequent generation/conversation reads use 404 canonical fallback with no terminal push promised. Missing, unknown, mismatched, wrong-cause, or unreadable required evidence aborts before any evidence mutation and preserves artifacts. After the protocol, remove `data/<user-uuid>/` entirely. Startup never recreates absent parents; validated absent/deleted-parent disposable records are swept without a `deleted` generation state. Unexplained orphan WAL or missing required WAL evidence aborts startup rather than being deleted from filename alone. Notification queues are process-local and lost on crash. Requires typing the username to confirm.

### Providers (`_system/providers.json`)

- List and view non-sensitive config (`hasApiKey: boolean`, never the key), including `capabilities.tools` and `capabilities.requestTokenCount` when present, with the verification source required by Phase 5. Add, edit, remove.
- Secrets are **write-only** (INV-25): the edit DTO accepts `apiKey` (replace), `clearApiKey: true`, or neither (keep). The key is never returned.
- Every create/edit re-runs the full SSRF validation (INV-19), with a "test connection" action that uses the same guarded client.
- Writes are atomic, and the provider registry reloads in-process without a restart.

### Models and settings (`_system/settings.json`)

- Model visibility (hide specific `(providerId, modelId)` pairs from users; hidden pairs fail validation for non-admins); manual discovery refresh.
- Settings: `registrationMode` (overrides env once set), default model, and the global tool arrays `disabledTools` and `disabledArchives` from ADR-0001 §8. **Phase 9 owns this global store, its admin API, validation, and atomic writes.** Each array contains unique decoded names under the ADR's comparison rules; writes are atomic and any disable takes precedence for live calls only. Per-conversation `.tools.json` writes belong to Phases 16–17, not this global admin API. Phase 17 archive toggles extend this Phase 9 store and its validation rules rather than creating another store. Attachment limit settings are added in Phase 11, not here.
- Manual conversation index rebuild for a given user or all users.

### Authorization and audit

- An admin router with a single server-side `requireAdmin` that resolves the role from the fresh user record, not the client (INV-24). UI hiding is cosmetic only.
- Audit log in `_system/audit/<yyyy-mm>.jsonl`: actor, action, target, timestamp, outcome. Never secret values, passwords, or message content.

### UI

An admin section in the existing shell: users, providers, models, settings, and maintenance (index rebuild). Destructive actions need confirmation.

## Required tests

For **every** admin route (enumerated from the router): unauthenticated → 401, non-admin → 403 `FORBIDDEN`, disabled admin → 401, admin → success.
Also: role escalation attempts (a user sending `role` anywhere is rejected by schema); a demoted admin is locked out on the next request; disabling requests cancellation subject to first-outcome arbitration, its open SSE stream receives the actual final event once (`cancelled` for a valid cancellation winner, `completed` if completion already won, or `failed` with conflict metadata) then closes, and subsequent requests return `401` after session revocation (never a cross-user-style `404`); last-admin protection (demote, disable, delete, self); SSRF on create/edit/test; global `disabledTools`/`disabledArchives` validation, uniqueness, atomic writes, and live-only precedence; tests proving global admin writes use Phase 9's store while per-conversation sidecar writes remain in Phases 16–17 and Phase 17 archive toggles reuse this store/validation; audit entries written and free of secrets; user deletion proves both live orderings before removing the directory, prevents subsequent external calls/appends, and drains an already-enqueued outcome exactly once only in the surviving process; a separate crash-before-any-client-attach case with a mark before terminal enqueue proves read-only associated outcome/recoveryIntent schema and abort-condition validation first, deletion without append, WAL-first/checkpoint-last disposable cleanup, subsequent 404 canonical fallback with no terminal push, and the same 404 on a second healthy restart; missing/unknown/mismatched evidence aborts before any evidence mutation with artifacts preserved; validated absent/deleted-parent records are swept without recreating blocks, orphan-WAL/missing-required-WAL startup abort and cleanup-retry behavior are proven, and the user can't log in.
**Secret exposure check**: set known sentinel secrets, call every admin and user route, and assert no response body, header, or log line contains them.

## Out of scope

Billing, analytics, bulk operations.

## Acceptance

All gates pass. `ARCHITECTURE.md` is updated (admin model, audit format, INV-24 to INV-26).

Commit: `feat(phase-9): admin dashboard with server-enforced authorization`
Tag: only when explicitly requested by the owner; otherwise leave the local phase branch untagged

Deliver the phase report and **STOP**.
