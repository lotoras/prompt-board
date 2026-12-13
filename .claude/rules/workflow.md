# Workflow — how to handle change requests

Work in one main loop: read, plan, edit, run the checks and verify yourself, loading skills and
tools on demand. Spawn agents only for a context reason (step 4), never to split by role.

The selected driver (Claude or Codex) owns this loop. In Codex, read the relevant
`.claude/rules/` files and use `.claude/agents/` as briefs for native workers.
Read known files directly. Use local search for small questions or if a worker fails.
For a broad search, use a fresh native worker. In Codex use GPT-6 Luna at low effort
(brain_locator). For dependencies use GPT-6.2 Sol at medium (brain_explorer).
In Claude use Haiku Explore for files and Sonnet Explore for dependencies.
Ask for file paths and line ranges. Verify the evidence yourself. Keep project skills,
rules, plans, test commands and safety checks available to both drivers.
Claude agent model names and Agent, Workflow and SendMessage calls apply only in Claude.
In Codex, wait for workers and verify their results before finishing.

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
4. **Build** — in the main loop. Before any spawn ask: does the agent need this conversation's
   context?
   - **yes** → do it yourself, or use a fork (same model, shared cache) for a side task or a second
     approach;
   - **no, and you only need to know where something is** (unknown-scope sweeps, big logs, git
     archaeology) → the native search worker above that returns paths and line ranges, not conclusions, ≤300 words;
     what you must understand, and known files, you read yourself, once;
   - **no, and the parts are independent** (multi-concern review, research sweep, many-file
     mechanical edits, independent layers) → a Workflow of fresh workers, only for files you have
     not already read — `electron-main-coder` / `react-coder` / `testing-coder`. By
     default set no `model` on a worker, so it runs on the session model at the session's effort:
     a cheaper model also makes mistakes on work that looks mechanical. This is a default, not a
     ban: a cheaper model is fine for a part you judge simple and low-risk;
   - **it must not see how the work was done** → black-box verification: `testing-coder` red tests
     or a threebrain review.

   The architects (`electron-main-architect`, `react-architect`, `testing-architect`) are
   on-demand: use one only when the user asks for a separate design pass.
5. **Verify** — run `npm test` and `npm run typecheck` (tsc --noEmit) yourself and read the diff
   before reporting done.
   After code changes, offer the optional threebrain pass once. Claude uses the Stop hook.
   Codex asks in chat with a Stop hook reminder. Only fresh Astra 6.3 or Fable 5.2 sessions review.

## Spawned agents
Briefs are self-contained: objective, exact paths + line ranges, findings already gathered,
constraints, output format + word cap. Returns: `Result / Files changed (path:lines) / Deviations /
Open questions`, ≤200 words (explorers ≤300). Plans and large findings travel as files
(`.claude/plans/`, `.claude/findings/` — gitignored scratch). In Claude, prefer continuing an agent
(`SendMessage`) over respawning. Waiting on background work: end the turn; never spawn a
placeholder agent.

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
- **Codex tests.** When Claude leads and the user says "use codex", dispatch `codex:codex-rescue`
  (`--model gpt-6.1-sol --effort medium`; `--effort high` for auth/billing/migrations/concurrency/
  money-date math/complex parsing) to write the failing tests; fall back to `testing-coder` if
  Codex is unavailable or out of quota.
- **Threebrain.** In Codex, use a chat message for the offer. Prompt Board currently returns
  empty answers for Codex question cards. Use adversarial Astra review when `src/auth/**`,
  `**/migrations/**` or `**/billing/**` are touched; explicit review phrases ("review this",
  "tear this apart", "rescue") still fire on their own; the Codex stop-review gate stays disabled.
