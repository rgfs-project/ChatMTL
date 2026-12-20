# Phase 5 — Providers and Models

Read `VIBE.md`, `.Phases/00-contracts.md`, `ARCHITECTURE.md`, and `docs/provider-notes.md`. Follow the workflow in contracts §10.

## Goal

A stable provider abstraction, multiple providers/endpoints, authoritative model discovery and validation, SSRF protection, and provider-independent conversations.

## In scope

### Configuration — `_system/providers.json`

- Entries: `{ id, name, kind: "openai-compatible", baseUrl, apiKey?, timeoutMs, capabilities: { vision?: boolean, reasoning?: boolean, tools?: boolean, requestTokenCount?: boolean }, contextTokens? }`. `requestTokenCount: true` is the authoritative config opt-in for an adapter that counts the exact serialized request body, but it is used only together with verification in the Phase 5 capability evidence record (`docs/provider-notes.md` for live-provider claims); it is never inferred from a generic tokenize endpoint or probe, and a flag without verification is unknown. Absent, `false`, unknown, or unverified means the ADR-0001 §7 exact-body `ceil(UTF8ByteLength(exactSerializedRequestBody) / 3)` fallback. `contextTokens` is used only when verified through this config/discovery contract; otherwise `DEFAULT_CONTEXT_TOKENS` applies.
- If the file is missing at startup, bootstrap one `local` provider from `LLAMA_BASE_URL`/`LLAMA_API_KEY` so Phase 2–4 behavior is preserved. After that, the file is authoritative. (Admin editing arrives in Phase 9. For now, edit the file and restart.)
- The file is validated at load. An invalid entry is disabled and logged; it doesn't crash startup.

### Provider abstraction

- Refine the Phase 2 interface based on what generation actually needs. No speculative methods.
- Normalized errors per contracts §5.
- Capabilities: from provider discovery where `docs/provider-notes.md` shows it's reliable, otherwise from config. Record which source was used. For tools, absent or `false` means unsupported; live eligibility also requires conversation existence/non-deletion, the server tool registry, and settings in ADR-0001 §8. Historical tool blocks are never replayed and need no capability decision. Request-level counting has the separate explicit `requestTokenCount` config source above; current UNVERIFIED notes require fallback and must not be treated as a completed live verification.

### Models

- The model key is `(providerId, modelId)`. Model ids are opaque strings; never parse them.
- Discovery cache per provider with an explicit TTL, stale-while-revalidate, and a manual refresh function.
- Failure policy: a failed refresh keeps the last good list, marked `stale: true`. Only a successful response replaces it. A provider that has never succeeded shows as `unavailable` with an empty list. Discovery failures never block startup.
- Before cap queue, reservation, or user append, every generation validates the pair against authoritative fresh server-side discovery, refreshing once on a miss. Failure returns its actual safe model/provider/discovery error with `details.persistence: "none"`, no cap side effect, and no user append; an invalid pair at cap returns the model/provider error rather than `GENERATION_CAPACITY`. The browser's pair is untrusted (INV-18).
- After acceptance, recheck the pair immediately before every provider call or tool dispatch in the conversation-lock dispatch critical section. Failure sends no new external call and follows guarded terminal `failed` with the actual safe error code and actual DTO disposition under the applicable phase rules, preserving partial output; HTTP 400 is unavailable after `202`. From Phase 6, a successful Canonical commit preserves the root code with null conflict, while an Unpersisted conflict uses only the exact `noWriteCause` mapping.
- Discovery normalization remains authoritative: a models-body deadline maps to `PROVIDER_TIMEOUT`, and malformed discovery or applicable upstream/protocol failures map to `PROVIDER_ERROR`.
- `GET /api/providers` (non-sensitive DTO: id, name, status, capabilities) and `GET /api/models` (grouped by provider, with `stale` flags).

### SSRF (INV-19)

- Scheme allow-list (`http`, `https`); no URL credentials; no fragments.
- Explicit host policy: `ALLOW_PRIVATE_PROVIDER_HOSTS` (default `true`, since local llama.cpp is the primary use case) and `PROVIDER_HOST_ALLOWLIST` (optional). Link-local and cloud metadata ranges (`169.254.0.0/16`, `fd00:ec2::254`, etc.) are always blocked.
- Resolve DNS and check every resolved address at **request time**, pinning the connection to the checked address (to defeat DNS rebinding). Validating the URL string alone is not enough.
- Redirects from providers are not followed.
- The same validation runs on config load, on every future edit (Phase 9), and on every outbound request.

### Conversations

- They stay provider/model independent. The assistant block's `provider`/`model` attributes (already in `formatVersion: 1`) are filled in. No format change is needed or allowed.
- Removing a provider from config never touches conversations. Old messages keep their attribute values, and new generations just can't select it. Historical tool blocks remain transcript-only and are skipped on every provider; no historical call-ID mapping is performed.
- UI: the model selector groups by provider, shows stale/unavailable states, and lets you switch provider/model mid-conversation.

## Required tests

A second provider implementation (mock) to prove the abstraction; provider listing; model listing; valid generation; unknown provider; unknown model; a pair that is valid on provider A but sent against B; provider A → B continuity in one conversation; unreachable provider at startup; refresh failure keeps the stale list; unexpected model list shapes; SSRF (every blocked category, DNS rebinding via a test resolver, redirect refusal, URL credentials); provider removal leaves conversations intact; absent/false tool capability and provider changes preserve historical tool-skip behavior; explicit `requestTokenCount` verified-true/false/absent/unknown/unverified-true and invalid-counter-result tests proving exact-body counting or fallback, with generic tokenize/UNVERIFIED evidence never enabling it; verified versus absent context-length tests proving `DEFAULT_CONTEXT_TOKENS` fallback; no `apiKey` in any response. Model-validation ordering tests prove pre-cap/reservation/append rejection with `details.persistence: "none"`, no append, and model-error precedence at cap, including with an older attempt; post-acceptance invalidation before provider/tool dispatch sends no new external call and follows guarded terminal `failed` with actual error/DTO and preserved partial output, never post-`202` HTTP 400; discovery-timeout and malformed-discovery cases with no usable stale entry assert exact `PROVIDER_TIMEOUT` and `PROVIDER_ERROR` respectively.

## Out of scope

Admin UI and admin provider routes (Phase 9), non-OpenAI-compatible provider kinds.

## Acceptance

All gates pass. `ARCHITECTURE.md` is updated (provider model, cache policy, SSRF policy, INV-18/19). `README.md` explains `providers.json` and that it holds secrets.

Commit: `feat(phase-5): multi-provider model discovery and validation`
Tag: only when explicitly requested by the owner; otherwise leave the local phase branch untagged

Deliver the phase report and **STOP**.
