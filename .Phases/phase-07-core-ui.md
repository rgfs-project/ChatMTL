# Phase 7 — Core UI

Read `VIBE.md`, `.Phases/00-contracts.md`, and `ARCHITECTURE.md`. Follow the workflow in contracts §10.

## Goal

Build the core desktop chat interface on the existing server contracts. No new server behavior except what's strictly needed for display, and that must be reported.

## In scope

### Layout

- Fixed header, fixed sidebar, an independently scrolling transcript, and a composer pinned below the transcript.
- The document/body never becomes the transcript's scroll container. Use nested flex/grid with `min-height: 0` / `min-width: 0` where needed.
- Sidebar collapse on desktop. Overlays (menus, model selector, dialogs) render through a portal and are never clipped by ancestor overflow.
- Lucide icons.

### Conversations

List with an active state, create, select, rename, delete (with confirmation), and a malformed-conversation state that explains the problem and offers only delete.

### Messages

- Markdown rendering with an established library (e.g. `react-markdown` + `remark-gfm`), with raw HTML **disabled** and output sanitized. Links get `rel="noopener noreferrer"`, and `javascript:`/`data:` URLs are stripped (INV-22).
- Code blocks with horizontal scroll inside the block, never the page. A copy button.
- Reasoning shown collapsed by default, visually distinct from the answer.
- Assistant `status` shown for `cancelled`, `failed`, `timed_out`, and `interrupted`.
- `tool` blocks render as distinct, user-visible tool call/result records with their decoded name, status, and safely rendered result body; they are never flattened into user/assistant text or replayed into prompts (ADR-0001 §§1, 9). Tool rendering never changes stored Markdown.
- Rendering never changes stored Markdown.

### Composer and generation

- Enter sends, Shift+Enter adds a newline, and a stop button is available during generation. The composer remains editable while a generation is active; submission is guarded client-side and `GENERATION_IN_PROGRESS` is enforced server-side. Send/Cancel use guarded `aria-disabled` rather than native disabling so keyboard focus is retained (Phase 2/8 behavior).
- The UI consumes server-owned state. Browser lifecycle events (unload, visibility change) never cancel. Reconcile by server-issued ids.
- Model selector: remembers the last-used `(providerId, modelId)` **per conversation** in client state, falling back to the user's last-used pair. Selection is always validated by the server.

### Scroll intent

- Auto-scroll only while the user is pinned to the bottom (within a small threshold).
- A user scroll away from the bottom unpins. Programmatic scrolls and content growth never count as user intent (track scroll origin explicitly).
- A "jump to latest" control appears when unpinned and new content arrives.

### Focus Management (WCAG 2.4.3)

- Route changes: focus moves to main content heading
- Modal open: focus trapped inside, returned to trigger on close
- Sidebar toggle: focus moves to first nav item when expanded
- Conversation switch: focus moves to transcript
- Generation complete: focus stays put (never stolen)
- `FocusManager` utility module for consistent behavior
- INV-30: Focus is managed on all route changes and overlay interactions
- **INV-31 carried forward:** every animation, transition, shimmer, cursor, toast, and scrolling behavior introduced in this phase honors `prefers-reduced-motion: reduce`; non-essential motion is removed rather than merely slowed, and the Phase 6 static-text/no-blink/no-auto-scroll rules remain in force.

### Component Documentation

Create `docs/components/` with state documentation for each component:

- `button.md` — variants (ghost, primary), states (default, hover, active, disabled, loading)
- `input.md` — states (default, focus, error, disabled)
- `message-bubble.md` — variants (user, assistant, system, tool), states (streaming, complete, error), including tool name/status/result rendering and the historical-transcript-only rule
- `sidebar.md` — states (expanded, collapsed, hover)
- `modal.md` — states (open, closing), focus trap behavior
- `toast.md` — variants (info, success, error), states (entering, visible, exiting)
- `dropdown.md` — states (closed, open), keyboard navigation

### Visual Regression Testing

- Playwright screenshot comparison tests
- Baseline captures: empty state, conversation with messages, streaming state, sidebar collapsed/expanded, mobile drawer
- Baselines stored in `tests/visual-baselines/`
- Visual diff runs on every PR

## Checks

Component tests (Vitest + Testing Library) for: pin/unpin logic, jump-to-latest, streaming state transitions, tool-block name/status/result rendering without prompt replay or stored-Markdown mutation, the malformed state, keyboard send/newline with focus retained when Send/Cancel becomes aria-disabled, and XSS payloads (`<script>`, `<img onerror>`, `javascript:` links, HTML in code fences) rendered inert. Focus management tests: route change focus, modal focus trap, sidebar toggle focus. Reduced-motion tests named for INV-31 emulate `prefers-reduced-motion: reduce` and prove every new animation/toast/transition is disabled while content and controls remain usable.

Playwright tests for: independent transcript scroll in a 200-message conversation; streaming while scrolled up doesn't move the viewport; jump-to-latest; sidebar collapse; overlay not clipped. Visual regression: screenshot comparison against baselines.

## Out of scope

Final visual polish (Phase 14), mobile layout (Phase 10), uploads UI (Phase 11), new persistence/provider/auth features.

## Acceptance

All gates, including E2E and visual regression, pass. `ARCHITECTURE.md` notes the rendering pipeline, focus management, reduced motion, and INV-22, INV-30, and INV-31. `docs/components/` is populated.

Commit: `feat(phase-7): core chat interface and conversation navigation`
Tag: only when explicitly requested by the owner; otherwise leave the local phase branch untagged

Deliver the phase report and **STOP**.
