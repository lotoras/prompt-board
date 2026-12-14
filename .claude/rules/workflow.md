# Workflow — how to handle change requests

Keep the selected driver and effort. Read matching rules, skills and known files directly.
Use native search workers for broad searches and dependency tracing per threebrain.
Check their evidence. In Codex, use .claude/agents as briefs and ignore Claude model pins.

1. **Understand** — read the files involved and find the layer that owns the change:
   - **main** (`src/main/`, `src/preload/`) — filesystem, OS, IPC handlers, session
     registry/liveness/transcript/watcher logic, kanban persistence, node-pty →
     `electron-main-*`.
   - **renderer** (`src/renderer/`) — UI, React components, client state, drag-and-drop, terminal
     view → `react-*`.
   - **shared** (`src/shared/types.ts`, `pathKey.ts`) — cross-cutting models and the IPC contract.
   - **tests** (Vitest unit + React Testing Library, colocated / `test/`) → `testing-*`.

   Put new logic in the layer that owns it from the start; outer layers stay thin and delegate.
   Logic needed at two or more call sites gets one home in the owning unit.
2. **Plan** — for multi-step work, write `.claude/plans/<slug>.md` with acceptance criteria and
   revise it as results come in. Minimal change, existing helpers and patterns, no unrelated
   refactors, no new files or abstractions the task doesn't need. Ambiguity or several valid
   approaches → ask the user.
3. **Tests** — check for existing tests covering the behavior; if none exist, suggest the right
   test type and ask. For code with automated tests, write the failing test first and watch it
   fail (use the `test-driven-development` skill); config, docs and prompt files are exempt.
   Planned multi-file work → `testing-coder` writes the red tests from the plan first (black-box;
   Claude delegates them to Codex only on "use codex"). Small changes → write the test
   yourself, before the code.
4. **Build** — keep related work with the driver. Use fresh workers for independent tasks
   and black-box checks. Use the relevant briefs from .claude/agents.
   Available workers include `electron-main-coder`, `react-coder`, `testing-coder`.
   Use architects only for a requested design pass. Verify all results yourself.
5. **Verify** — run `npm test` and `npm run typecheck` (tsc --noEmit) yourself and read the diff
   before reporting done.
   After code changes, offer the optional threebrain pass once. Claude uses the Stop hook.
   Codex asks in chat with a Stop hook reminder. Only fresh Astra 6.3 or Fable 5.2 sessions review.

## Worker briefs
Give the task, paths, evidence, constraints and output format. Keep plans and findings private
in `.claude/plans/` and `.claude/findings/`. Limit reports to 200 words, searches to 300.
Codex waits for workers. Claude can resume on notification. Never spawn placeholders.

## Project specifics
- **IPC channels.** A new or changed IPC channel is a `shared` + `electron-main` change that the
  renderer then consumes: agree the contract in `src/shared/types.ts` first; then main (contract +
  handler + preload) and renderer (consumer) can proceed in parallel.
- **Shared-logic homes.** When logic would live at two or more call sites, give it a single home
  (e.g. `src/shared/*` or a `src/main/sessions/*` module) — never inline it into an IPC handler,
  React component or event handler and extract it later.
- **Process boundary check (verify).** Confirm the renderer never imported Node/`fs` and all main
  access went through `window.api`.
- **Red tests.** When red tests exist, the implementation's goal is to make them pass; never edit
  those tests — if one looks wrong, flag it and decide with the user.
- **Plan acceptance criteria.** Plans for planned work carry acceptance criteria; the red tests
  are derived from them.
- **Escalation.** After two failed fixes, revisit the plan. In Claude, use an Opus coder or
  `/codex:rescue` when the user asked for Codex.
- In Claude, follow threebrain for explicit Codex test delegation. Fall back to `testing-coder` if unavailable.
- **Threebrain.** In Codex, use a chat message for the offer. Prompt Board currently returns
  empty answers for Codex question cards. Use adversarial Astra review when `src/auth/**`,
  `**/migrations/**` or `**/billing/**` are touched; explicit review phrases ("review this",
  "tear this apart", "rescue") still fire on their own; the Codex stop-review gate stays disabled.
