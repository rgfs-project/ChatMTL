# Phase 8 — State and Loading

Read `VIBE.md`, `.Phases/00-contracts.md`, and `ARCHITECTURE.md`. Follow the workflow in contracts §10.

## Goal

Review and harden the existing client state and loading architecture. Improve it; don't rewrite it without a reason you can state.

## In scope

- **Concurrent cold start**: session, conversation list, and models load in parallel wherever they don't depend on each other (render-as-you-fetch). The session check must not serially gate requests that can safely race; if the others 401, they're discarded when the session resolves as unauthenticated.
- **Auth state**: explicit `unknown` state. No authenticated or unauthenticated UI flashes during load.
- **Stable shell**: the app shell doesn't remount on navigation or auth refresh.
- **Request lifecycle**: one shared mechanism (an established library such as TanStack Query, justified, or one coherent hand-rolled layer) that provides request ownership, abort on supersession, deduplication of identical in-flight requests, and stale-response rejection (INV-23). No per-component variants. No `useRef` run-once flags to defeat Strict Mode.
- **Optimistic updates and authoritative reconciliation**: the user message is shown immediately with a client-temporary id and reconciled to the server's `userMessageId` from `202`. Never infer persistence from HTTP status alone, and never infer attempt identity solely from `latestAttempt`, the newest canonical user, or an older `lastSubmission`:
  - Definite pre-append rejection with `details.persistence: "none"` rolls back only the temporary entry with an error.
  - Post-append/pre-acceptance `422` or known `500` carries `details: { "persistence": "user-appended", "userMessageId" }`. Discard the temporary entry, reload/reconcile that exact durable user as unanswered, show the error, and never automatically resubmit or offer a one-click duplicate. This includes initial `422 CONTEXT_TOO_LARGE`; canonical user content is never rolled back.
  - Automatic association after a lost/ambiguous response requires authoritative ids from the same/previous `202` or definite error response. Otherwise keep the optimistic entry unconfirmed, show the canonical conversation without merging it, guard further submission, and require **explicit user confirmation** to associate it with a canonical user/generation or discard it. A newer attempt from another session must never capture the optimistic entry; never auto-retry.
  - Once attempt identity is established, apply one precedence: same-response post-append error metadata → exact user unanswered with error; matching accepted checkpoint → resume; complete canonical group → actual canonical id/state, with content supplied by the conversation response, even when its checkpoint is `none-retained` or evicted; positive definite pre-acceptance evidence → unanswered with error; ambiguous no checkpoint/no group → `unknown` with canonical user visible when present; malformed/conflict → `unknown`. `latestAttempt` itself is metadata with no content field, has no `unanswered` DTO state, and is conversation-level evidence, not identity proof. Post-eviction fallback uses actual complete-group status and reserves `unknown` for no-group/ambiguous/conflict cases. There is no second persistent source of truth.
- **Generation 404 recovery**: discard the subscription and resync canonical conversation state by `assistantMessageId`. Actual canonical content/status wins; a canonically complete assistant is never marked failed merely because its disposable generation record was evicted. If no matching block exists, show status unknown/reload and never fabricate failure or auto-retry creation.
- **Session expiry mid-use**: any 401 moves auth to `unauthenticated` once, preserves the composer draft in memory, and returns to the same conversation after re-login.
- **Error boundaries** at the shell, sidebar, and transcript levels, with retry.
- **Empty states**: no conversations, no models available, all providers unavailable.

## Required tests

Tests must show behavior, not just that requests were made:

- cold concurrent load (assert overlapping request timings with a controllable mock server);
- hard reload;
- slow network;
- reordered responses (an older response resolving last never wins);
- rapid conversation switching and rapid model switching;
- Strict Mode double-mount causes no duplicate mutations;
- optimistic reconcile and rollback for definite `details.persistence: "none"`, plus post-persistence `422 CONTEXT_TOO_LARGE` and known post-append/pre-acceptance `500`: exact `userMessageId` reconciliation, durable user reloaded, no canonical rollback, and no automatic/one-click duplicate resubmission;
- known post-append `500`, uncertain initial-checkpoint recovery, and crash before acceptance **with an older accepted generation already present**: authoritative ids or explicit user confirmation prevent reconciliation to the older `lastSubmission` and no duplicate generation/user retry occurs; a two-session/newer-attempt test proves session B cannot capture session A's optimistic entry;
- lost `202` after durable acceptance, before and after restart recovery: authoritative attempt ids or explicit user confirmation reconciles existing user/assistant ids without duplication, further submission stays guarded until reconciliation, and post-eviction fallback uses actual canonical complete-group status or `unknown` for no-group/ambiguous cases rather than auto-retrying;
- generation 404 after TTL and cap housekeeping eviction: canonical complete parent resyncs by `assistantMessageId` and remains complete; no matching block shows status unknown (INV-20/23). Lost-`202` after eviction proves complete-group actual status versus accepted-no-write/no-group `unknown`, and paused housekeeping/GET races prove tombstoned ids are never resumable;
- session expiry mid-use;
- error boundary recovery;
- empty states.

Add Playwright coverage for rapid switching, slow-network cold load, an ambiguous send with an older accepted generation requiring authoritative identity or explicit confirmation, and a two-session newer-attempt case proving no wrong association or duplicate submission.

## Out of scope

New product features. If a missing server capability blocks correct behavior, document it rather than adding it.

## Acceptance

All gates pass. The phase report includes timing evidence of concurrent loading. `ARCHITECTURE.md` documents the client data layer, identity-confirmed reconciliation with `latestAttempt` used only as conversation-level evidence, and INV-20/23.

Commit: `feat(phase-8): resilient client state, loading, and request lifecycle`
Tag: only when explicitly requested by the owner; otherwise leave the local phase branch untagged

Deliver the phase report and **STOP**.
