# llama.cpp provider notes

> Live probe: **NOT RUN — LLAMA_BASE_URL is not set.** Every live item is UNVERIFIED; no behavior is guessed.
> The deterministic HTTP fixture used by tests is a test double, not live-provider evidence.

## Live observation register

| Item                                              | Status         | Observation                                                |
| ------------------------------------------------- | -------------- | ---------------------------------------------------------- |
| GET /v1/models response shape and model id format | **UNVERIFIED** | LLAMA_BASE_URL is not configured; no live request was made |
| Streaming chunk shape and finish reasons          | **UNVERIFIED** | LLAMA_BASE_URL is not configured; no live request was made |
| Streaming finish reasons                          | **UNVERIFIED** | LLAMA_BASE_URL is not configured; no live request was made |
| Final usage/timings chunk                         | **UNVERIFIED** | LLAMA_BASE_URL is not configured; no live request was made |
| reasoning_content behavior                        | **UNVERIFIED** | LLAMA_BASE_URL is not configured; no live request was made |
| Context length discovery (/props and router mode) | **UNVERIFIED** | LLAMA_BASE_URL is not configured; no live request was made |
| Tokenize endpoint availability                    | **UNVERIFIED** | LLAMA_BASE_URL is not configured; no live request was made |
| Authentication with LLAMA_API_KEY                 | **UNVERIFIED** | LLAMA_BASE_URL is not configured; no live request was made |
| Authentication without LLAMA_API_KEY              | **UNVERIFIED** | LLAMA_BASE_URL is not configured; no live request was made |
| Unknown-model error response                      | **UNVERIFIED** | LLAMA_BASE_URL is not configured; no live request was made |
| Oversized-prompt error response                   | **UNVERIFIED** | LLAMA_BASE_URL is not configured; no live request was made |
| Multi-model discovery                             | **UNVERIFIED** | LLAMA_BASE_URL is not configured; no live request was made |
| Multi-model/router behavior                       | **UNVERIFIED** | LLAMA_BASE_URL is not configured; no live request was made |
| Streaming endpoint error responses                | **UNVERIFIED** | LLAMA_BASE_URL is not configured; no live request was made |

## Deterministic mock fixture (verified test double only)

- **verified:** `GET /v1/models` returns `data[]` with string ids and a numeric `context_length` fixture value.
- **verified:** streaming fixtures use OpenAI-compatible `choices[0].delta.content`, separate `delta.reasoning_content`, `finish_reason`, final usage/timings metadata, and `data: [DONE]`.
- **verified:** the fixture can return deterministic malformed chunks, HTTP failures, stalled streams, and cancellation gates for tests.
- **UNVERIFIED:** these fixture choices do not establish what any live llama.cpp version or router does.

## Limitations

- Context budgeting and tokenization remain UNVERIFIED until a live probe establishes the endpoint and response shape; Phase 3 must not assume a tokenize endpoint or per-model context length.
- Reasoning output depends on the model and llama.cpp `--reasoning-format` configuration; absence in one probe is not proof of universal absence.
- The oversized-prompt probe is bounded and may not exceed a large live context; a successful response is not evidence that oversized prompts are accepted generally.
- All upstream reads are byte-bounded and every upstream-derived note field is sanitized (control characters removed, length bounded, HTML and Markdown/table metacharacters escaped); a body that exceeds the bound is recorded as UNVERIFIED rather than read without limit.
- Request deadlines stay active through body consumption; a stalled body yields UNVERIFIED notes rather than a hung probe. Stream behavior notes are verified only for cleanly completed streams; partial streams (timeout, buffer bound, or EOF without a terminal chunk) are UNVERIFIED with observed evidence preserved. Distinct finish reasons, listed models, and total detail length are capped with truncation reporting.
- No credentials, raw upstream bodies, message contents, stack traces, or filesystem paths are written to this file.
