# Spider / realtime dev loop + manual UI test plan

Use this loop to check the agent dock, the Agents table, and the run view in Pi.

## How the loop works
- Vite 8 (Rolldown + Oxc) bundles `packages/host/src/extension.ts` into `dist/extension.js`
  directly from the TS source. `pnpm run dev` runs `vite build --watch`, which rebuilds on save (about 40 ms).
- A global dev shim at `~/.pi/agent/extensions/spider-dev.ts` loads the bundle. Pi discovers it on its own,
  and because it is global, pi shows no project-trust prompt. The shim imports the built bundle dynamically
  **with a cache-buster**, so pi's `/reload` always runs the latest build. It points at `dist/extension.js` in the checkout where you ran `pnpm run dev:link`.
- After you save and vite rebuilds, type `/reload` in pi. You do not need to restart.

> The shim is for development only, and it is global, so spider loads in every pi session. Remove it when you finish:
> `rm ~/.pi/agent/extensions/spider-dev.ts`

## One-time setup
1. `pnpm run dev:link` installs the global dev shim (`~/.pi/agent/extensions/spider-dev.ts`).
2. `pnpm run build` produces a first `dist/extension.js`, so the shim has something to import.
3. In terminal 1, at the repo root, run `pnpm run dev` and leave it running. It rebuilds on every save.
4. In terminal 2, run `pi` in any project you want to test in. A real repo gives subagents something useful to do.

## The loop
Edit a UI file. Vite rebuilds, and terminal 1 shows `built in NNms`. Type `/reload` in pi, then test again.

---

## Manual test checklist

### A. Extension loads
- [ ] In pi, ask: *"call the spider tool with action control, command doctor"*. It returns health output.
      This result proves that pi discovered the shim and that the shim loaded the bundle.

### B. Agents table
- [ ] With no active or retained runs, type `/agents`. The table shows `No agents`. Press `Esc` to return to the editor.
- [ ] Press **Option+Shift+↑**. The same covering table opens.
- [ ] Set `ui.footer=false` and start a new session. `/agents` still opens the table.

### C. Dock and table with a live agent
- [ ] Start a subagent. The dock above the editor shows the agent name, role, animated mark, and elapsed time.
- [ ] Start a second subagent. The dock replaces the name with role counts on the same row.
- [ ] Click the dock summary. Select a run with the arrow keys and press `Enter`. The child transcript replaces the table without exposing the parent chat.
- [ ] Type a steer and press `Enter`. Check that it reaches the child once. Check that the parent draft and cursor are unchanged.
- [ ] Type a draft. Press `Esc` to clear it. Press `Esc` again to return to the same row.
- [ ] Press `PgUp` while a reply streams. The top message stays in place. Press `End` to follow new replies again.
- [ ] Open `/agents <run-id>`. Shrink the window below 24 columns or 9 rows. The view hides the composer and still lets you leave with `Esc`.
- [ ] Press `Alt+X` twice within three seconds on an active run. Confirm that the cancelled transcript stays open and read-only.
- [ ] When a run finishes, the dock stops counting it. Its status and final elapsed time remain in the table until the run expires.

### D. Handoff edges (chain / pipeline)
- [ ] Ask: *"use spider to run a chain: step 1 a scout lists files, step 2 a worker summarizes step 1."*
- [ ] Open the first run in the table. Check for the recorded handoff as stage 2 starts.

### E. renderResult (themed tool output)
- [ ] Run `spider remember` (to stage a memory), `recall`, and `search`. Each tool result renders as a
      themed **Panel** (a title and a body), not as raw JSON.

### F. Interactive /ledger
- [ ] Type `/ledger`. The overlay lists the authorized session's active work.
- [ ] Open a workstream and inspect its next action, steps, and evidence.
- [ ] Press `Esc` to return or close the overlay.

### G. Realtime reload proof
- [ ] Edit a visible string, for example the spinner frames or a label in
      `packages/ui/src/agents/footer.ts` (or the glyph in `packages/ui/src/index.ts`).
- [ ] Terminal 1 shows `built in NNms`.
- [ ] In pi, run `/reload`, then open the table or start an agent again. Your change is visible.

## Teardown
- Run `pnpm run dev:unlink`. It removes the global shim, so spider stops loading in every pi session.
- Press Ctrl-C to stop the `pnpm run dev` watcher.

## Notes / gotchas
- The footer is **session-scoped**. It shows only runs from the current pi session, so start runs
  from the same pi you are watching.
- Widgets exist only in **interactive** pi (not `-p` or `--mode rpc`), so run this loop in an interactive `pi`.
- If `/reload` does not show a change, check that terminal 1 rebuilt (save again), and that the
  shim still points at `dist/extension.js`.
