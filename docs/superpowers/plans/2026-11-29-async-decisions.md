# Async decisions and status implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans for inline execution or superpowers:subagent-driven-development if the maintainer chooses delegation. Steps use checkbox (`- [ ]`) syntax. Review each PR as a whole, not after each task.

**Goal:** Let a session's main agent ask a question without stopping work, receive the user's answer in context, and keep a status report the user can read at any time.

**Architecture:** Keep per-session rows in the local project database. The host owns the two tool verbs, the answer delivery queue, and Pi lifecycle hooks. The UI package draws the dock links and fullscreen screens using those same rows.

**Tech Stack:** TypeScript, SQLite via db-core, Pi and pi-tui 1.5.2, Vitest, GitHub Actions.

**Spec:** [Async decisions and status report](../specs/2026-11-29-async-decisions-design.md). Read the spec and compare the four approved mocks (`links.png`, `decisions-a.png`, `status.png`, `answer-band.png`) before implementing the UI. The spec wins where a mock differs in copy or behavior.

## Global constraints

- The session's main agent owns both verbs. A one-shot subagent reports to its parent instead. Posting returns immediately. The agent keeps working or sets `waiting` and ends its turn. Do not ask the same thing in chat.
- `title` and option `label`: at most 60 characters. `why`: at least 40. `effect`: at least 20. Require 2 to 4 options with unique labels. Reserve `Other`, `Type something.`, and `Next`. At most 8 decisions can be open per session. `multiSelect` and `waiting` default to false.
- Use the Font Awesome scale-balanced glyph U+F24E with a pad cell in Nerd style. Render the decision link in the session accent. The status link uses Font Awesome `route` U+EDA6 with a pad cell; its icon and word are muted (gray) and its age dim. Do not put waiting text on the decision link or list. At 110 columns or more, the preview is beside the options. Below 110 columns, it is below them.
- Alt+Shift+D opens Decisions and Alt+Shift+S opens Status. Both are configurable, and `/decisions` and `/status` open them too. Pi's own Alt+D (delete word forward) stays untouched. Esc returns to the chat without changing the chat editor's text or cursor. Drafts do not survive reload.
- Keep the last 5 status reports. Default `decisions.statusNudgeMinutes` to 20 minutes of active agent time. The reminder enters the next model step and never the visible transcript. A waiting decision reports blocked kind `question` with `Waiting for your decision`.
- No new dependencies, no rpiv install or vendored package, and no global Pi version-floor change. No cross-session questions, changing a submitted answer, localization, or list in the Herdr panel.
- Use existing isolated worktrees or give each implementation worktree its own APFS copy of `node_modules`. Never install or symlink dependencies on the Mac. Run at most one test file at a time with `--maxWorkers=1`. Typechecks, builds, full suites, and any real-app checks run off the Mac.

## Review focus

- A different process or an update races with Enter. The store refuses a stale draft against changed options, and the screen stays open with the new context. See Tasks 2 and 6.
- Pi reloads after appending the message but before Spider records delivery. The next activation recognizes the transcript entry and does not send it again. See Task 4.
- A fork inherits old transcript entries, including `D1`. The fork has no decision rows and a new `D1` in the fork does not inherit the parent's receipt. See Task 4.
- An RPC client has `hasUI: true` but cannot show a custom component. Posting refuses before writing; status still saves. See Task 3.
- An unrelated Pi dialog interrupts an idle session. Clearing the decision's blocked status leaves that dialog's native status and editor focus alone. See Task 9.

## Decisions

- **Placement.** Keep SQL in `packages/db-core/src/{schema,migrate}.ts`, persistence and validation in `packages/host/src/decisions/`, and Pi-independent render components in `packages/ui/src/decisions/`. Todo is a workspace package with store, verbs, and UI-facing command. Memory also has consumers outside the host. This feature has no independent consumers or new skill collection. A host module and UI components fit the current import direction without workspace metadata, lockfile, or build changes.
- **Session boundary.** Use Pi's native session ID and native cwd, not the agent's tool parameters or `/bind` destination. Todos take `ActionCtx.db` and `sessionId` and also have explicit cross-session lookup. Decisions have no such lookup. Resolve the physical worktree via `resolveProject(cwd, { explicitCwd: true })` and open its `project.db` with `openProject`. This keeps outstanding answers reachable if the agent changes `/bind`. A resume or reload keeps the native ID. A new session or fork has a different ID even if its transcript contains the parent's answers.
- **Local schema.** Add only local tables; do not add Roam descriptors or triggers. Keep `SCHEMA_VERSION = 14`: Roam currently treats database and wire version 14 as a compatibility boundary (`packages/roam/src/agent.ts`, `packages/db-core/src/roam/{apply,export}.ts`). Add idempotent worktree DDL through `migrate()` even on an already-stamped v14 DB. An older reader ignores the extra tables. This also avoids a needless global or repo migration.
- **Input.** Trim text before checking lengths by Unicode code point. Titles, labels, and status bullets are single-line, nonblank text. `why`, question, effects, notes, custom answers, and previews can contain line breaks. Reject terminal control characters other than normal line breaks and tabs in multiline fields. Match reserved names and duplicates after case-folding. Match recommendation labels to the trimmed option exactly. `update` is a patch; `recommended: null` clears the recommendation. Revalidate the merged decision and reject an empty patch. `done` and optional `risks` can be empty, while `now` and `next` require at least one bullet. Do not put an artificial minimum on `question` or recommendation `reason` beyond nonblank text.
- **Release split.** In PR 1 register the verbs and test answer delivery through the controller, but refuse `ask post` in production until a Decisions screen is wired. Do not teach the agent to post to an unreachable screen. Enable posting and add the ask guidance in PR 2. Add the status upkeep guidance in PR 3. `status set` and `view` work from PR 1.
- **Receipts.** A decision is answered in SQLite before sending. Mark it delivered only when its matching Pi custom entry exists, not on `sendMessage` return or in Pi's `message_end` callback. Use same-session entry reconciliation before replay. Guarantee one accepted transcript entry per decision on a normal reload or resume; do not claim exactly-once model processing across a crash. Keep undelivered answers pending on a headless activation rather than letting an unattended print job start an extra turn.
- **Drafts and marks.** Keep drafts and selected rows in the UI session, never in the agent's context. Store a decision revision and last viewed revision. After a meaningful update, keep the note, reset the choice and custom answer, and ask the user to review before submitting. `Enter` submits from the picker or either inline editor. `Esc` closes from any focus without sending. In multi-select, a custom answer is an alternative to selections; a note can accompany either.
- **Shortcuts.** Pi's `tui.editor.deleteWordForward` defaults to Alt+D and Alt+Delete, so the maintainer moved the defaults to Alt+Shift+D (decisions) and Alt+Shift+S (status). Neither is a Pi default (Pi's own `app.session.tree` default `alt+shift+t` shows Alt+Shift letters parse), and Spider registers neither (it uses `alt+o` and `alt+shift+up`). Document how to remap or turn off each shortcut. Use Pi's `registerShortcut`, not raw terminal interception. Keep `/decisions` and `/status` as access paths when a host rejects a key or a terminal does not route it.
- **Time and read state.** Count time only between `agent_start` and `agent_end`, across turns and retries. Use a monotonic clock and no interval timer for reminders. Put status read baselines and active-time checkpoints in Pi custom entries, scoped to native session ID, so normal reload and resume preserve them without a third table. A crash can lose time since the last checkpoint. The first status view has no previous baseline, so it marks nothing as newly added.

## File map and shared interfaces

| Owner | Files and responsibility |
| --- | --- |
| db-core | `packages/db-core/src/{schema,migrate}.ts` ships and upgrades the local tables. The migration parity test exercises old and fresh stores. |
| Host domain | `packages/host/src/decisions/{types,store,actions}.ts` defines rows, answer shapes, tool validation, and session-scoped reads and writes. |
| Host lifecycle | `packages/host/src/decisions/{session,delivery,answer-band}.ts` owns activation, Pi message receipts, and transcript registration. `packages/host/src/decisions/{screens,config,status-nudge,blocked}.ts` adds shortcuts, screens, clock, and program state. |
| Host registration | `packages/host/src/{extension,dispatch,render-result}.ts` adds the actions. `packages/host/src/control.ts` and `packages/ui/src/screens/config-schema.ts` expose settings. The existing agents mount hosts the links. |
| UI | `packages/ui/src/decisions/{links,decision-screen,status-screen}.ts`, `packages/ui/src/components/reader.ts`, and `packages/ui/src/agents/footer.ts` own rendered rows and hit targets. `packages/ui/src/icons.ts` supplies the two icons. |
| Guidance | `packages/superpowers/src/agentsmd-content.ts`, `packages/pstack/skills/ketchup/SKILL.md`, `NOTICE.md`, and `README.md`. |

Use these domain shapes. Timestamps are epoch milliseconds. Booleans map to checked SQLite integers. `id` is the displayed `D<number>`; the internal key is the pair of `sessionId` and `number`.

```ts
type DecisionId = `D${number}`;
type DecisionOption = { label: string; effect: string; preview?: string };
type Recommendation = { label: string; reason: string };
type DecisionFields = {
	title: string; why: string; question: string; options: DecisionOption[];
	recommended?: Recommendation; multiSelect: boolean; waiting: boolean;
};
type DecisionPatch = Partial<Omit<DecisionFields, "recommended">> & { recommended?: Recommendation | null };
type DecisionAnswer = { kind: "options"; labels: string[] } | { kind: "custom"; text: string };
type AnswerDraft = { id: DecisionId; revision: number; answer: DecisionAnswer; note?: string };
type StatusReport = { headline: string; done: string[]; now: string[]; next: string[]; risks?: string[] };
type StoredStatus = { version: number; report: StatusReport; createdAt: number };
```

A decision record contains `DecisionFields` and `{ id, sessionId, number, revision, seenRevision, createdAt, updatedAt }`. Define `Decision` as `OpenDecision | AnsweredDecision | WithdrawnDecision` on `state`. Answered rows add `answer`, optional `note`, `answerSeq`, `answeredAt`, and nullable `deliveredAt`. Withdrawn rows add `withdrawReason`. Return concrete variants from mutations. Keep SQLite row shapes private and convert JSON once on read. Give UI components local read-only view types; the host adapts domain records to those types. Do not import `@spider/host` into `@spider/ui`.

## Pi and repository reference points

- In the installed `@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts`, `ExtensionAPI.sendMessage(message, options): void` accepts `customType`, `content`, `display`, and `details`, with `deliverAs?: "steer" | "followUp" | "nextTurn"` and `triggerTurn?: boolean`. `ExtensionContext.isIdle()` is the runtime idle check. `core/agent-session.d.ts` also has `AgentSession.sendCustomMessage(...): Promise<void>`, but the extension API does not expose that promise. `core/agent-session.js` catches that promise in the extension binding and emits errors asynchronously.
- The same extension declarations define `mode`, `hasUI`, `session_start` and its `startup`, `reload`, `new`, `resume`, and `fork` reasons, `session_shutdown`, `agent_start`, `agent_end`, `agent_settled`, `turn_start`, `turn_end`, `context`, `appendEntry`, and `registerShortcut`. `core/session-manager.d.ts` defines read-only `getCwd`, `getSessionId`, `getSessionName`, `getSessionFile`, `getEntries`, and `CustomMessageEntry`. A given event does not supply the current native ID. `core/messages.d.ts` declares `convertToLlm`; its implementation converts Pi custom messages to model user text. `display: false` hides paint, not context or persistence.
- Follow `packages/host/src/slash.ts` for optional send APIs. It checks `typeof pi.sendMessage === "function"` and chooses delivery options. Do not use its chat or toast fallback for answer delivery. `packages/host/src/session-context.ts` already reads native session identity. `modes/rpc/rpc-mode.js` supplies dialog UI but explicitly does not support `ui.custom` components. Require `ctx.mode === "tui"`, `ctx.hasUI`, `typeof ctx.ui.custom === "function"`, an installed answer controller, and the message API for posting. If an older host does not expose the capability, refuse rather than save an unanswerable decision.
- `ExtensionUIContext.custom<T>` and `setWidget` are in `core/extensions/types.d.ts`. So is `registerMessageRenderer<T>(customType, renderer)`, where the renderer returns `Component | undefined`. Pi-tui `dist/tui.d.ts` defines `OverlayOptions`, `OverlayHandle`, and local-coordinate `TuiMouseEvent`; `dist/components/{mouse-region,scroll-view,input}.d.ts` defines `MouseRegion`, `ScrollView`, and the input widget. `dist/keybindings.d.ts` exposes `getKeybindings()` and `getResolvedBindings()`. Pi's `core/extensions/runner.js` decides conflict priority, and `modes/interactive/components/custom-editor.js` calls extension shortcuts before normal editing.
- Pi-tui `dist/program-status.d.ts` and `dist/terminal.d.ts` expose `ProgramStatus` and `Terminal.setProgramStatus`. Do not call the terminal setter directly. `ui.custom` offers a scoped `blocked: { kind, message }` source that stays active while an overlay is hidden until `done()`. Pi's `modes/interactive/program-status-reporter.js` owns the native working, error, and completion states. Spider does not currently emit `herdr:blocked`. Herdr's `packages/herdr/src/status/{register,adapter}.ts` intercepts the native terminal status and preserves blocked status, including when subagents run. The event is a separate Pi event bus notification (`core/event-bus.d.ts`), not how Herdr learns the status.

## Execution and phase gates

Use one PR per phase. PR 1 builds on this plan and spec. Refresh `origin/main` before creating implementation branches, and preserve the reviewed stack. PR 2 builds on PR 1. While PR 2 is reviewed, start PR 3 on PR 1's stable SHA. Start with the clock and blocked-state modules and their tests in Tasks 8 and 9, plus the Ketchup text and test in Task 11. Leave shared config, extension, and screen wiring until PR 2 lands. Transplant the independent commits onto the linear PR 2 result before finalizing PR 3. Do not merge main into any branch or force-push. If a pushed branch needs rebuilding, use a new branch and stop for an integration decision rather than rewriting it.

For every task, run the exact command in the red step and verify the stated mismatch. Run it again for green. Where a task names two files, run the commands sequentially. `npm test -- <file> --maxWorkers=1` runs the repo's Vitest without a download. Use scratch DBs and an in-memory terminal or a scripted provider; do not launch Pi or Herdr. In every commit step stage only that task's named files, write the indicated subject and any trailer to a file in agent scratch, and use `git commit -F <file>`. Check `git var GIT_AUTHOR_IDENT` and `git log -1 --format=%B | awk 'length > 72'`. Add the indicated `Release-note:` trailer only to a user-facing commit.

At each phase gate, rerun the listed files separately and verify `git diff --check`. Run the following committed-inventory check after the task commits. Set `$base` to the phase's parent SHA. Additions must be in the selector inventory; absence fails the command.

```bash
node --input-type=module -e '
	import assert from "node:assert/strict";
	import { changedBetween, testInventory } from "./scripts/selection/select.mjs";
	const root = process.cwd(), inventory = new Set(testInventory(root));
	for (const { status, file } of changedBetween(root, process.argv[1], "HEAD")) {
		if (status !== "D" && /^packages\/[^/]+\/src\/.+\.test\.ts$/.test(file)) {
			assert.ok(inventory.has(file), file);
			console.log(file);
		}
	}
' "$base"
```

The current selector is `scripts/selection/select.mjs`, not `scripts/select-tests.mjs`. It selects every changed root test from the Git tree and follows static imports and named file inputs. No new workspace, `test-resources.json` bundle consumer, test duration record, or hand-edited selection map is needed for these tests. Use packages' stock SDK imports and `src/**/*.test.ts`. For a test that reads a non-code input, name the file in the test. If you instead introduce a built fixture or a bundle reader, add it to the policy and verify `node scripts/selection/sweep.mjs` in CI.

GitHub runs `npm run typecheck` within **compile**, plus selected tests and build, in `.github/workflows/pr.yml` for PRs targeting `main`. Inspect **select tests** and the **typecheck · test · build** result for the exact submitted head. Confirm it includes the phase's files. For a stacked PR not yet targeting `main`, trigger the full CI workflow with `GH_TOKEN=$(gh auth token --user guru-irl) gh workflow run ci.yml --ref <phase-branch>` until the PR can target `main`. Watch the associated run once with `GH_TOKEN=$(gh auth token --user guru-irl) gh run watch <run-id> --exit-status --interval 120`. Require successful compile, tests, and build before landing. Do not run `npm run typecheck` or the full suite locally.

## Phase 1: verbs, storage, delivery, and the answer band

### Task 1: Migrate fresh and deployed worktree databases

**Files:** Modify `packages/db-core/src/{schema,migrate}.ts`. Test `packages/db-core/src/__tests__/schema-migration-parity.test.ts`.

**Interfaces:** Export `DECISIONS_SCHEMA: string` from `schema.ts` for reuse by `WORKTREE_SCHEMA` and `migrate()`. Stores use the two tables below.

- [ ] **Red:** Add `adds decisions to a deployed worktree v14 without a new wire version`. Create a scratch v14 fixture starting from a migrated worktree, then remove the two feature tables to model the already-shipped shape. Seed an existing todo before reopening. Add fresh worktree, repo, and global cases and repeat the migration on the repaired DB.

```ts
expect(featureTables(reopened)).toEqual(["decisions", "status_reports"]);
expect(reopened.pragma("user_version")).toBe(14);
expect(todoText(reopened)).toBe("Keep the existing todo");
expect(fullSchemaShape(reopened.raw)).toEqual(fullSchemaShape(freshWorktree.raw));
expect(featureTables(freshRepo)).toEqual([]);
expect(featureTables(freshGlobal)).toEqual([]);
expect(schemaVersionAfterSecondOpen).toBe(schemaVersionBeforeSecondOpen);
```

- [ ] **Roam guard (spiderman's ruling, 2026-11-29):** Add `keeps roam capture on with the decision tables` to the same file. Build (a) a fresh worktree DB after `migrate()` and (b) an already-stamped v14 worktree DB missing both tables, then reopened by the new build. For both, `validateRoamLayout(db, "worktree", "inspect")` must report `triggerDrift: []`, and `roam_meta.capture_enabled` must stay `1`. Also assert that no trigger exists on `decisions` or `status_reports`. Hard rules: never add a trigger on the new tables (layout.ts counts any trigger outside `GENERATED_TRIGGERS` as drift and silently turns capture off), so maintain derived columns in code. Never use names starting with `roam_`, `freeze_` or `intercom_`, or the name `sessions`. Run the add-if-missing DDL only on the writer open path, inside the existing immediate transaction; roam's read-only opens must never run it.
- [ ] **Run red:** `npm test -- packages/db-core/src/__tests__/schema-migration-parity.test.ts --maxWorkers=1`. Expect the deployed and fresh worktree case to find no feature tables. Keep historical migration tests in this file passing after the change.
- [ ] **Implement:** Store `decisions(session_id, number, title, why, question, options_json, recommended_json, multi_select, waiting, state, revision, seen_revision, answer_json, note, withdraw_reason, created_at, updated_at, answer_seq, answered_at, delivered_at)`, primary key `(session_id, number)`. Add `idx_decisions_session_answer_seq`, a partial unique index on `(session_id, answer_seq)` where `answer_seq IS NOT NULL`. Check state and Boolean values; defaults are `open`, revision `1`, and seen revision `0`. Store `status_reports(session_id, version, report_json, created_at)`, primary key `(session_id, version)`. Use no cross-table foreign keys, as for todos. Include the DDL in the fresh worktree schema, in the older worktree upgrade inside the transaction, and in the current-version worktree migration when either table or the index is missing. Run the additive repair in the existing immediate writer transaction, not in the fast-path inspection. Keep current-version healthy opens write-free. Do not change global or repo DDL or Roam triggers.
- [ ] **Run green:** Repeat the Task 1 command. Expect the file to pass, including the repeated open and the historical parity cases.
- [ ] **Commit:** `feat(db): migrate session decision and status tables`.

### Task 2: Save and read decisions and reports

**Files:** Create `packages/host/src/decisions/{types,store}.ts`. Test `packages/host/src/decisions/store.test.ts`.

**Interfaces:** `openDecisionStore(db: Db, sessionId: string, now?: () => number): DecisionStore`. Methods: `list(): Decision[]`, `post(fields: DecisionFields): OpenDecision`, `update(id: DecisionId, patch: DecisionPatch): OpenDecision`, `withdraw(id: DecisionId, reason: string): WithdrawnDecision`, `answer(draft: AnswerDraft): AnsweredDecision`, `markSeen(id: DecisionId, revision: number): void`, `pendingAnswers(): AnsweredDecision[]`, `markDelivered(id: DecisionId): void`, `setStatus(report: StatusReport): StoredStatus`, and `viewStatus(): StoredStatus | null`. Export `validateDecisionFields(fields: unknown): DecisionFields` and `DecisionInputError` with a `field: string` and actionable `message`. The store does not own its DB connection.

- [ ] **Red:** Add `isolates session numbers and prunes reports`, `keeps a stable order and refuses a ninth open decision`, and `cannot submit a stale revision or answer twice`. Use two connections to the same scratch DB, a fixed date, and two native IDs. Submit two decisions in reverse posting order with the same timestamp. Close and reopen the connection before checking persistence.

```ts
expect([parent.post(fields).id, fork.post(fields).id]).toEqual(["D1", "D1"]);
expect(other.list()).toEqual([]);
expect(() => parent.post(fields)).toThrow(/8 open.*withdraw|8 open.*wait/i);
expect(parent.post(fields).id).toBe("D9"); // After one of D1–D8 has closed.
expect(() => parent.answer(beforeUpdate)).toThrow(/updated.*review/i);
expect(reopened.pendingAnswers().map(row => row.id)).toEqual(["D3", "D2"]);
expect(() => reopened.answer(answeredAgain)).toThrow(/open decision/i);
expect(reopened.viewStatus()?.version).toBe(6);
expect(storedVersions(db, "parent")).toEqual([2, 3, 4, 5, 6]);
expect(storedVersions(db, "fork")).toEqual([1]);
```

- [ ] **Run red:** `npm test -- packages/host/src/decisions/store.test.ts --maxWorkers=1`. Expect the new store import to fail initially. After adding the signatures, confirm an unimplemented write does not create or return the expected row.
- [ ] **Implement:** Allocate the next `number` from the maximum across all states and check the open limit inside one immediate transaction. Keep open rows oldest first by number. Check open state and expected revision atomically on submit. Validate labels, duplicates, cardinality, and custom text before saving. Save selected labels in option order; use an increasing `answer_seq` for submission order, even when timestamps tie. Revalidate the merged payload on `update`; leave a no-op update's revision unchanged. `markSeen` advances only the revision actually viewed. `withdraw` closes only an open row and saves the reason. A single status write allocates the next version, inserts the row, and prunes beyond 5 in one transaction. All queries filter on the store's `sessionId`.
- [ ] **Run green:** Repeat the Task 2 command. Expect no duplicate answer, no stale write, ordered pending answers, and the retained versions above.
- [ ] **Commit:** `feat(decisions): store session decisions and reports`.

### Task 3: Register the `ask` and `status` verbs

**Files:** Create `packages/host/src/decisions/{actions,session}.ts`. Modify `packages/host/src/{extension,dispatch,render-result}.ts`. Test `packages/host/src/decisions/actions.test.ts`.

**Interfaces:** `executeDecisionAction(args: SpiderArgs, access: { store: DecisionStore; canPost: boolean; onChange(change: DecisionChange): void }): DecisionToolResult`. Use a discriminated `DecisionChange`: `{ kind: "posted" | "updated" | "withdrawn" | "answered"; decision: Decision }` or `{ kind: "status"; status: StoredStatus }`. `DecisionToolResult` is `{ error: string; field?: string }` on refusal or `{ text: string; details: DecisionReceipt | DecisionList | StoredStatus | null }` on success. A `DecisionReceipt` has `id` and `state: "open" | "withdrawn"`. A `DecisionList` has `open: OpenDecision[]` and `closed: ClosedDecisionSummary[]`; the closed variants retain only the fields listed in the implementation step. `DecisionSession` exposes `store: DecisionStore`, `ctx: ExtensionContext`, `admitted(): boolean`, `subscribe(fn: (change: DecisionChange) => void): () => void`, `notify(change: DecisionChange): void`, and, after Task 4, `submit(draft: AnswerDraft): AnsweredDecision`. One instance per admitted native session activation. Use an injectable `openStore` and UI capability in the test fixture, not a model parameter.

- [ ] **Red:** Extend the real registration fixture pattern from `packages/host/src/__tests__/extension.test.ts` to capture `registerTool` and call `spider.execute`. Add `registers both actions and delivers their model text and cards`, `refuses child and no-answer UI without writing`, and table-driven `refuses invalid fields before saving`. In the table cover `op`, missing fields, title 60/61, why 39/40, effect 19/20, option count 1/2/4/5, trimmed duplicates, all three reserved labels, missing question and invalid recommendation label or reason, non-Boolean flags, unknown IDs, closed IDs, invalid patch, blank withdrawal reason, and unknown or cross-session fields including `cwd`, `on`, and `session`. For `status` cover required arrays, empty `done`, optional `risks`, blank bullets, multiline headline, and forged `waitingOnYou`. Put a corruption or failed DB-open case beside the healthy one. Check the registered parameter schema permits the valid payload and communicates the field rules.

```ts
expect(posted.details).toMatchObject({ id: "D1" });
expect(plain(postedCard)).toContain("Posted D1");
expect(listed.details).toMatchObject({ open: [{ id: "D1", why: validWhy, options }], closed: [] });
expect(answerHistory.details.closed[0]).toMatchObject({ id: "D1", answer: { kind: "options", labels: ["Write-through"] }, note: "Keep counts fresh." });
expect(withdrawHistory.details.closed[0]).toMatchObject({ id: "D2", state: "withdrawn", withdrawReason: "No longer needed." });
expect(invalid.details).toMatchObject({ field: "options[1].effect" });
expect(text(invalid)).toMatch(/options\[1\]\.effect.*20/);
expect(rowsAfterInvalid).toEqual(rowsBeforeInvalid);
expect(text(rpcRefusal)).toMatch(/nobody can answer.*final reply/i); // `hasUI` is true in this case.
expect(headlessStatus.details).toMatchObject({ version: 1 });
expect(text(childRefusal)).toMatch(/report.*parent/i);
expect(text(unavailable)).toContain("/doctor");
```

- [ ] **Run red:** `npm test -- packages/host/src/decisions/actions.test.ts --maxWorkers=1`. On the base, expect the registered schema to omit the actions and the tool to return `unknown action: ask` or `unknown action: status`.
- [ ] **Implement:** Add `ask` and `status` to `SpiderAction` and `VALID`, to the `SPIDER_PARAMETERS` action enum, and to the activation's `registerAction` closures. Extend the shared `op` enum with `post`, `update`, `withdraw`, and `set`; reuse `list` and `view`. Add the spec fields at the top level, including `reason` for withdrawal. Parse raw tool fields at the action boundary so it can return field-and-fix text. Pass typed post/status data to the store. A partial update still validates the merged row in the same transaction, where the actual existing fields are known. `ask list` returns `{ open, closed }`: full open records oldest first and closed records newest decision number first. Closed records contain only id, title, state, and the answer and note or withdrawal reason. `status view` returns the latest `{ version, report, createdAt }`, or a clear `No status report yet.` message with null details. Use `toToolResult` for model text without ANSI. Add `ask` and `status` cases to `renderSpiderCall` and `renderSpiderResult` for short labels and readable details, using the existing plain body and error card conventions. No new structured adapter tool.
- [ ] **Wire the native session:** In `dispatchWithDoctorSnapshot`, check child, native ID, UI, and scope before resolving any DB. Then call `buildActionCtx` with the native session cwd as an explicit cwd in a copy used only for resolution. Pass the original arguments to `dispatch` and use the owned handler map as with `todo`. Add optional `decisionAccess` to `ActionCtx` with the exact access type of `executeDecisionAction`. Use the resolved `ctx.db` in the action and use the same explicit native cwd for the activation's independently owned UI and delivery store. Map DB open or SQLite read/write failures to `Session database unavailable. Run /doctor.` Keep validation refusals separate. Refuse children before optional accounting opens a DB. Close the activation-owned connection and listeners on session shutdown or ID change. Honor `ordinaryWorkAllowed()` for all producers, including delayed work. Publish committed changes only. `canPost` defaults false at the PR 1 mount; tests can supply an answer controller. Headless `status set` and `view` still work. Do not offer post guidance yet.
- [ ] **Run green:** Repeat the Task 3 command. Expect valid registrations and model text, no DB writes on refusals, and runnable status in print and RPC mode.
- [ ] **Commit:** `feat(decisions): register ask and status actions` with `Release-note: Save and read a session status report.`

### Task 4: Deliver one custom message per saved answer

**Files:** Create `packages/host/src/decisions/delivery.ts`. Modify `packages/host/src/decisions/session.ts` and `packages/host/src/extension.ts`. Test `packages/host/src/decisions/delivery.test.ts`.

**Interfaces:** `DECISION_MESSAGE_TYPE = "spider.decision"`; `DecisionMessageDetails = { sessionId: string; id: DecisionId; answerSeq: number; title: string; answer: DecisionAnswer; note?: string }`; `makeDecisionMessage(decision: AnsweredDecision): Pick<CustomMessage<DecisionMessageDetails>, "customType" | "content" | "display" | "details">`. `installDecisionDelivery(pi: Pick<ExtensionAPI, "on" | "sendMessage">, active: () => DecisionSession | undefined): { wake(): void; dispose(): void }`. The active session supplies its stored native identity, Pi context, and admission predicate.

- [ ] **Red:** Add `uses a busy steer and starts an idle custom turn`, `records only Pi entries as receipts`, and `replays the head once in order and ignores inherited receipts`. Use `createAgentSession`, `DefaultResourceLoader` and `fauxProvider` as in `packages/host/src/__tests__/memory-turn-drop.test.ts`. Capture actual model request messages. Hold the first step or a tool with a promise; submit during it, then release it. Test idle separately. In a scratch persisted SessionManager fixture with an existing assistant entry, cover save-before-send, throw or not-appended send, append-before-SQL-ack, repeated reload, same-session resume, and new/fork IDs. Use a matching fake receipt only for the precise crash window; verify the Pi contract with the real scripted provider test.

```ts
expect(steeredModelText).toContain("User decision D1: Cache strategy\nQuestion: Which strategy?\nAnswer: Write-through\nNote: Keep counts fresh.");
expect(customStarts).toEqual(["spider.decision"]); // Idle case; busy case has none.
expect(receipts(session).map(entry => entry.details.id)).toEqual(["D3", "D2"]);
expect(beforePiAppend.deliveredAt).toBeNull();
expect(recovered.pendingAnswers()).toEqual([]);
expect(reloadsOfAcceptedAnswer.map(countAnswerEntries)).toEqual([1, 1]);
expect(receipts(fork).filter(r => r.details.sessionId === forkId)).toHaveLength(1);
```

- [ ] **Run red:** `npm test -- packages/host/src/decisions/delivery.test.ts --maxWorkers=1`. Expect the new delivery adapter to be absent initially. With exported stubs, expect no custom entry in the next provider request and undelivered rows after replay.
- [ ] **Implement:** Have `submit` save before notifying the UI and waking delivery. Snapshot usable sender and session context, and send with `{ deliverAs: "steer" }` when busy or `{ triggerTurn: true }` when idle. Pi turns custom content into user-role model text. Keep the explicit `User decision` marker, id, title, question, answer, and optional note in content; `details` is only for rendering and receipt correlation. Use `display: true`. Use one outstanding send at a time, in `answer_seq` order, and a per-activation attempted identity. Do not skip a failed head entry or auto-resubmit it in a loop. On a synchronous throw or settlement without a receipt, leave it pending for a later supported start and notify the user that the saved answer was not delivered. If Pi fails preflight before emitting any boundary event, rely on Pi's own error report; the row still remains pending.
- [ ] **Acknowledge and recover:** On `session_start` reconcile pending rows with `getEntries()` before scheduling the first send. Filter by custom type, native session ID, decision ID, and `answerSeq`; do not restrict receipts to the active tree branch. Reconcile again at `context` and `agent_settled` while a send is outstanding. Pi 1.5.2 emits `message_end` to extensions *before* appending the persisted custom entry, so the callback is not the receipt. Advance to the next answer only after observing the entry and writing `delivered_at`. Keep event handlers nonblocking. Schedule waking outside initial session event dispatch and fence all deferred work to the current activation and admission. If session start is headless, reconcile what is already present without sending. Let the next TUI activation replay the undelivered head. Do not use a retry timeout, a private Pi queue, or a call to `sendUserMessage`.
- [ ] **Run green:** Repeat the Task 4 command. Expect ordered, unique receipt entries and exact provider content from the actual Pi path. Verify a fresh `SessionManager.open(file)` sees the receipt in the persisted fixture, not only in the sending process.
- [ ] **Commit:** `feat(decisions): deliver saved answers through pi`.

### Task 5: Render a decision answer as a sent band

**Files:** Modify `packages/ui/src/icons.ts`, `packages/host/src/input-band/transcript.ts`, and `packages/host/src/extension.ts`. Create `packages/host/src/decisions/answer-band.ts`. Test `packages/host/src/input-band/user-band.test.ts` and `packages/host/src/decisions/answer-band.test.ts`.

**Interfaces:** `registerDecisionAnswerBand(pi: Pick<ExtensionAPI, "registerMessageRenderer">, options: { iconStyle(): IconStyle; inputBand(): boolean }): void`. Extract a shared pure `renderSentBand` in `transcript.ts` accepting `{ width, rows, colors, bar, caret, osc }`, where `rows: string[]`, `colors: { bg: string; ink: string }`, `bar: (glyph: string) => string`, `caret: string`, and `osc: boolean`. Return rendered `string[]`. Preserve the existing user path's pad and narrow/image fallbacks.

- [ ] **Red:** Add `uses the scale caret and renders title, choice and note without a chat prompt`, including a long wrap, widths 80 and 120, both icon styles, `ui.inputBand: false`, and malformed legacy details. Use the actual registered renderer as Pi would, with the `UserMessageComponent` fixture for parity. Assert a normal sent chat band still has the same output, OSC markers, and padding.

```ts
expect(nerdRows.join("\n")).toContain("\u{F24E} ");
expect(plain(nerdRows)).toMatch(/Cache strategy: Write-through\n.*Note: Keep counts fresh\./);
expect(plain(textRows)).toContain("⚖");
expect(plain(nerdRows)).not.toContain("❯");
expect(noteX).toBe(titleX);
expect(nerdRows.every(row => visibleWidth(row) <= 80)).toBe(true);
expect(ordinaryRowsAfter).toEqual(ordinaryRowsBefore);
```

- [ ] **Run red:** `npm test -- packages/host/src/decisions/answer-band.test.ts --maxWorkers=1`. Expect no `spider.decision` renderer or a stock purple message without the scale. Run `npm test -- packages/host/src/input-band/user-band.test.ts --maxWorkers=1` as the existing baseline.
- [ ] **Implement:** Add `decision: { text: "⚖", nerd: "\u{F24E} " }` to the shared icon map. Leave sent chat paint in the same `installTranscriptBands` path, including its OSC 133 and cache behavior. Reuse its half-height edges and accent bar for the custom renderer, with no OSC prompt markers for the custom message. Account for the Nerd pad in both first-line width and continuation indent. Paint the dim title, answer, and note on its own line. Use a plain decision row with the decision caret when bands are disabled. Return `undefined` if the renderer cannot read the details, so Pi can display the message content. Do not wrap or replace Pi's native click-to-expand handler.
- [ ] **Run green:** Repeat both Task 5 commands in order. Expect equivalent normal user bands and readable answer bands in both styles.
- [ ] **Commit:** `feat(ui): render decisions in a sent-message band`.

**Phase 1 gate.** Run the five task test commands and the existing user-band file separately. Run the committed inventory check. Verify `ask post` is guarded in the actual PR 1 production mount, and `status set` and `view` both work headlessly. Require GitHub compile with `npm run typecheck`, selected PR tests, and build as described above. No new local UI or browser launch.

## Phase 2: dock links and the Decisions screen

### Task 6: Build the live Decisions screen

**Files:** Create `packages/ui/src/decisions/decision-screen.ts`. Modify `packages/ui/src/components/reader.ts` and `packages/ui/src/index.ts`. Test `packages/ui/src/decisions/decision-screen.test.ts` and `packages/ui/src/__tests__/reader.test.ts`.

**Interfaces:** Extract `ReaderPane` from `TabbedReader` in `reader.ts`: `new ReaderPane(content: Component, env: ReaderEnvironment)`, with `render(width: number, height: number): string[]`, `page(delta: -1 | 1): void`, `reveal(row: number): void`, `reset(): void`, `handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined`, `invalidate(): void`, and `dispose(): void`. Keep existing `TabbedReader` API. `new DecisionScreen(ports: DecisionScreenPorts)` is a component with `refresh(): void` and `dispose(): void`. Ports give `readOpen(): readonly DecisionView[]`, `markSeen(id: DecisionId, revision: number): void`, `submit(draft: AnswerDraft): void`, `takeWithdrawal(id: DecisionId): string | undefined`, `drafts: Map<DecisionId, ScreenDraft>`, `close(): void`, `requestRender(): void`, `height(): number`, `theme: ThemeAdapter`, `projectPath: string`, `sessionName: string`, `initialId?: DecisionId`, and a Markdown render function. UI exports structurally compatible local types for the small view and draft contracts. `withdraw` is a change notification from the session, not a UI action.

- [ ] **Red:** Add `shows ordered decisions and previews at the 110-column breakpoint`, `keeps drafts and submits only the current revision`, and `follows live post, update and withdrawal without dropping another draft`. Drive component handles with rendered coordinates and `matchesKey`-compatible input. Check 80/109/110/120 columns, wheel and PgUp/PgDn, Tab/Shift+Tab, ↑/↓, digits, click, Space, Enter, `n`, and Esc. Include a long why and effect, empty selection, one and several selections, a custom answer, and a note. Feed a stale store rejection while the screen is open.

```ts
expect(plain(screen.render(80))).toContain("Decisions · 2 open");
expect(rowOf(plainRows80, "Preview")).toBeGreaterThan(rowOf(plainRows80, "No cache"));
expect(columnOf(plainRows120, "Preview")).toBeGreaterThan(columnOf(plainRows120, "Write-through"));
expect(submitted).toEqual([{ id: "D1", revision: 1, answer: { kind: "options", labels: ["Write-through"] }, note: "Keep counts fresh." }]);
expect(staleSubmissions).toEqual([]);
expect(afterUpdate).toContain("Review it before answering.");
expect(onWithdrawal).toContain("No longer needed.");
expect(afterWithdrawalAcknowledged).not.toContain("Release timing");
expect(sameActivationDraft.note).toBe("Keep counts fresh.");
expect(reloadedDrafts.size).toBe(0);
```

- [ ] **Run red:** `npm test -- packages/ui/src/decisions/decision-screen.test.ts --maxWorkers=1`. Expect no screen initially. With a stub, expect the render and submission assertions to fail. Run `npm test -- packages/ui/src/__tests__/reader.test.ts --maxWorkers=1` for the reader baseline.
- [ ] **Implement:** Reuse the reader's `ScrollView`, viewport-to-content coordinate mapping, and auto scrollbar. Keep the list fixed and detail pane scrollable. At 110 or more split the detail options and focused preview into two columns; below 110 put the preview below the options. Render terminal Markdown through the host's `getMarkdownTheme` adapter without external fetches. Display `new` for unseen revision 1 and `updated` for a later unseen revision. Mark only the decision rendered in the right pane as viewed. Keep the right pane scroll position for unrelated live changes; reset on selection change. Use Pi `Input` for custom and note fields within the overlay. Arrow keys move the option focus, digits and clicks pick without sending, Space toggles focused options in multi-select, and Enter sends. Escape always closes and retains drafts. On successful send select the next oldest open row (wrapping when needed) or close if none remain. On withdrawal of the active row, show the reason in the pane until Enter or navigation, then select the remaining row or close; drop that draft and immediately remove its list entry. Do not consume transcript clicks outside the overlay.
- [ ] **Run green:** Repeat both Task 6 commands sequentially. Expect preserved reader behavior, correct row and column layout, and live changes visible without reopening.
- [ ] **Commit:** `feat(ui): add the fullscreen decisions screen`.

### Task 7: Reach Decisions from the dock and keyboard

**Files:** Create `packages/ui/src/decisions/links.ts` and `packages/host/src/decisions/{screens,config}.ts`. Modify `packages/ui/src/{agents/footer,index}.ts`, `packages/host/src/agents/{agents-ui,mount}.ts`, `packages/host/src/{extension,control}.ts`, `packages/ui/src/screens/config-schema.ts`, `packages/superpowers/src/agentsmd-content.ts`, and `NOTICE.md`. Test `packages/host/src/decisions/screens.test.ts`, `packages/superpowers/src/__tests__/agentsmd-content.test.ts`, and `packages/host/src/__tests__/licence-notices.test.ts`.

**Interfaces:** `DockLink = { id: "decisions" | "status"; label: string; open(): void }`; `new DecisionLinks(theme: ThemeAdapter, links: () => readonly DockLink[])` implements a component. `registerDecisionScreens(pi: ExtensionAPI, active: () => DecisionSession | undefined, options: DecisionScreenOptions): DecisionScreens` with `openDecision(id?: DecisionId): void`, `dockLinks(): readonly DockLink[]`, `ready(): boolean`, `subscribe(listener: () => void): () => void`, and `dispose(): void`. `decisionShortcut(value: unknown): KeyId | "off" | undefined` accepts normalized `alt+<letter>` or `alt+shift+<letter>` and `off`. PR 2 uses `decisions.openKey` default `alt+shift+d`; Task 10 adds `decisions.statusKey` default `alt+shift+s`.

- [ ] **Red:** In `screens.test.ts`, use `TuiAltScreen` with a fake terminal, `VStack`, and the agent widget as a child. For `clicks only the right-aligned link and keeps the editor`, feed actual SGR mouse packets at coordinates derived from `getScreenLines()`, as in queue-click PR [#475](https://github.com/guru-irl/spider/pull/475). Assert no link at zero, singular/plural, click, no-op press outside the link, and Esc with the exact editor state. Cover no agents, `ui.footer: false`, a remapped shortcut, and turning the shortcut off. Add tests for the managed block's ask guidance and the full rpiv license notice.

```ts
expect(noContentRows).not.toMatch(/open decisions?/);
expect(oneOpenRow.trimEnd()).toMatch(/1 open decision$/);
expect(twoOpenRow.trimEnd()).toMatch(/2 open decisions$/);
expect(requestedScreen).toBe("decisions");
expect(editorAfter).toEqual({ text: "unfinished reply", cursor: 4 });
expect(offTargetHandled).toBeUndefined();
expect(registeredKeys).toContain("alt+shift+d");
expect(notice).toContain("Copyright (c) 2026 juicesharp");
```

- [ ] **Run red:** `npm test -- packages/host/src/decisions/screens.test.ts --maxWorkers=1`; `npm test -- packages/superpowers/src/__tests__/agentsmd-content.test.ts --maxWorkers=1`; `npm test -- packages/host/src/__tests__/licence-notices.test.ts --maxWorkers=1`. Expect no link or mount, the ask guidance assertion to fail, and no rpiv notice.
- [ ] **Implement:** Add a final link row to the `AgentFooter` widget, not Pi's bottom footer. Its component must retain hit rectangles from the last render, calculated with `visibleWidth`. Forward only the link rows' localized events. Claim unmodified left presses on painted targets when needed for Pi's click routing. Invoke the link only on the corresponding click, never on a press. Preserve the existing `AgentFooter` wheel routing for agent rows. Placement follows the spec's "Where the links sit": its own row with 0 to 2 subagents; on the right of the `+N more` overflow row with 3 or more (two agent rows plus that row, so the dock never grows); hidden while the subagent picker is open; at narrow widths drop the status link first, then move the decisions link to its own row. Test each case, including exactly 3 subagents (`+1 more`). Mount the widget if it has links even when no agent rows render. `ui.footer: false` still hides those agent rows. `packages/host/src/agents/agents-ui.ts` already forwards `handleMouse` from the `setWidget(..., { placement: "aboveEditor" })` component. `packages/host/src/input-band/pending.ts` shows the dock path; #475 is a reference for Pi's fullscreen routing, not a dependency or a patch to import. Do not write to the editor or intercept global clicks. Repaint on committed changes and release subscribers on shutdown. Open visible screens via the host's reload-tracked contexts. `packages/host/src/reload-activity.ts` wraps `session_start`, command and shortcut contexts so auto-reload and Move can see visible editor interactions. Explicit reload discards drafts as specified.
- [ ] **Wire:** Register `/decisions` and the configured key during extension registration through Pi, with the active context and native session taken when opening. Call `ctx.ui.custom(factory, FULLSCREEN_READER_OVERLAY)` with no `blocked` option. Dispose the overlay on session shutdown, keep one instance open, and allow `openDecision(id)` to focus a specific row for Phase 3. Set `canPost` after wiring succeeds. If Pi suppresses a key because a binding is reserved, leave the link and command working. Add `decisions.openKey` to the existing config defaults, config UI schema, layer validation and `controlConfig` set validation. Invalid stored values fall back to the next valid layer. Prefer `off` to a global interception. Explain how to remap or turn off the shortcuts in the final README.
- [ ] **Guide and credit:** Put this guidance in the `spider` tool description and the managed AGENTS block's tool section: `Post a decision instead of asking the same question in chat. Write why and each effect so the user can decide without scrolling. Keep working if you can. If not, set waiting and end your turn with one line saying what you are waiting on.` Keep `buildSpiderBlock().length <= 8500`, markers included. Condense redundant nearby wording rather than raising the cap. Put a `## rpiv-ask-user-question` section in `NOTICE.md` after `pi-copy-button`, with the upstream URL, `Copyright (c) 2026 juicesharp`, and the complete upstream MIT text. Credit the question format, validation rules, and option widgets. Do not add a package dependency or an update watcher. The README credit lands with Task 10.
- [ ] **Run green:** Repeat the three Task 7 commands sequentially. Expect the fake terminal to route the actual click to Decisions without changing the editor and all guidance/notice tests to pass.
- [ ] **Commit:** `feat(ui): open decisions from the agent dock` with `Release-note: Open and answer decisions from the agent dock.`

**Phase 2 gate.** Rerun the Task 6 and 7 test files individually, plus `npm test -- packages/host/src/__tests__/agents-ui.test.ts --maxWorkers=1` and `npm test -- packages/host/src/decisions/actions.test.ts --maxWorkers=1`. Require the actual dock mount to enable posting in TUI and keep refusing it in RPC. Check the new tests in the committed inventory. Require the GitHub typecheck, tests and build for this phase.

## Phase 3: status, reminders, blocked state, and docs

### Task 8: Add a silent reminder after active time

**Files:** Create `packages/host/src/decisions/status-nudge.ts`. Modify `packages/host/src/decisions/{config,session}.ts` and `packages/host/src/{control,extension}.ts` and `packages/ui/src/screens/config-schema.ts`. Test `packages/host/src/decisions/status-nudge.test.ts`.

**Interfaces:** `installStatusNudge(pi: Pick<ExtensionAPI, "on" | "appendEntry">, ports: { active(): DecisionSession | undefined; minutes(): number; now(): number }): () => void`. `now` is monotonic. `statusNudgeMinutes(value: unknown): number | undefined` accepts a positive finite number. `STATUS_NUDGE = "Update the Spider status report now with spider status set."`.

- [ ] **Red:** Add `counts only active time and nudges once at the next model step`, with `vi.useFakeTimers()` and a monotonic clock driven by the test. Drive `agent_start`, `context`, `turn_end`, `agent_end`, and restarts without sleeps. Use a scripted provider once to assert that the next request contains the message while the session entries and transcript do not. Include an idle gap of 2 hours, 19m59s active, 20 minutes, two further steps, a 40-minute crossing, `status set` reset, a normal reload with 10 minutes already counted, and a child call that sees no reminder. Check `decisions.statusNudgeMinutes: 5` and invalid config fallback.

```ts
expect(idleAfterTwoHours).not.toContain(STATUS_NUDGE);
expect(beforeTwentyMinutes).not.toContain(STATUS_NUDGE);
expect(atTwentyMinutes.filter(text => text === STATUS_NUDGE)).toHaveLength(1);
expect(sameInterval).not.toContain(STATUS_NUDGE);
expect(secondInterval.filter(text => text === STATUS_NUDGE)).toHaveLength(1);
expect(immediatelyAfterSet).not.toContain(STATUS_NUDGE);
expect(visibleSessionMessages).not.toContain(STATUS_NUDGE);
```

- [ ] **Run red:** `npm test -- packages/host/src/decisions/status-nudge.test.ts --maxWorkers=1`. Expect no reminder in the first eligible provider request or config unknown before wiring.
- [ ] **Implement:** Accumulate active time at `agent_end` and sample the running delta during the `context` hook. `turn_end` occurs within one active loop and does not stop or reset its clock. A successful `status set` resets the origin and reminder counter; if no report exists, time starts with the first active run. At the first eligible `context`, return a new array with a transient custom message (`customType: "spider.status_nudge"`, `display: false`) and record the active time at the reminder. Require another full interval before repeating, even if a long step crossed multiple intervals. Do not call `sendMessage`, `setTimeout`, or inject in a tool callback. Checkpoint `{ sessionId, reportVersion, activeMs, lastNudgeAtActiveMs }` via `appendEntry("spider.status-clock", ...)` at agent end or normal shutdown when timing changed. Read the last same-session checkpoint on rotation. Ignore it if its report version differs from the persisted report. On new or fork ignore inherited entries. Guard parent/admission and clear subscriptions on teardown. Add validated config to the existing defaults, config UI schema, layer diagnostics, and write validation rather than reading raw JSON in the feature.
- [ ] **Run green:** Repeat the Task 8 command. Expect exactly one transient reminder per active interval and none during idle or in the transcript.
- [ ] **Commit:** `feat(status): remind the agent when its report is stale`.

### Task 9: Publish and clear Herdr's question status

**Files:** Create `packages/host/src/decisions/blocked.ts`. Modify `packages/host/src/decisions/session.ts` and `packages/host/src/extension.ts`. Test `packages/host/src/decisions/blocked.test.ts` and `packages/herdr/src/__tests__/status.test.ts`.

**Interfaces:** `installDecisionBlocked(pi: Pick<ExtensionAPI, "on" | "events">, ports: { active(): DecisionSession | undefined; passiveUi(sessionId: string): Pick<ExtensionUIContext, "custom"> | undefined }): () => void`. Emit `pi.events.emit("herdr:blocked", { sessionId, kind: "question", message: "Waiting for your decision" })` once per blocked transition, not per row. Do not include decision text in terminal status or the event.

- [ ] **Red:** Add `reports question only once when an agent settles and clears it on resolution`. Drive `agent_end` followed by a continuation first, then `agent_settled`. Refuse blocked on an ordinary open row, active turn, headless host, or subagent. Exercise answer, withdrawal, another remaining waiting row, and reload while blocked. Add `removing decision status preserves a native auth dialog` with a scoped reporter fake patterned after Pi and a separate Herdr adapter assertion that forwards native `question` through while subagents are running.

```ts
expect(statusAfterIntermediateEnd).not.toMatchObject({ state: "blocked" });
expect(statusAfterSettle).toMatchObject({ state: "blocked", kind: "question", message: "Waiting for your decision" });
expect(events.filter(e => e.channel === "herdr:blocked")).toHaveLength(1);
expect(statusWithAnotherWaiting).toMatchObject({ state: "blocked", kind: "question" });
expect(statusAfterLastWithdrawal).toMatchObject({ state: "done" });
expect(otherDialogAfterClear).toMatchObject({ state: "blocked", kind: "auth" });
expect(editorFocusAfterClear).toBe(editorFocusBefore);
expect(reloadActivityWhileBlocked).toBe(false);
```

- [ ] **Run red:** `npm test -- packages/host/src/decisions/blocked.test.ts --maxWorkers=1`. Expect Pi's native resting state unchanged after an idle waiting decision. Run `npm test -- packages/herdr/src/__tests__/status.test.ts --maxWorkers=1` as a native adapter compatibility check.
- [ ] **Implement:** Recompute on `agent_settled`, on the relevant committed row changes when idle, and on same-session restore after outbox reconciliation. On `agent_start`, clear the source even if old decisions are still open. Open a hidden, non-capturing Pi custom overlay with an empty component, `overlay: true`, `overlayOptions: { nonCapturing: true, visible: () => false }`, and `blocked: { kind: "question", message: "Waiting for your decision" }`. Pi counts a hidden overlay as blocked. Supply `passiveUi` from the raw `activationContext` already retained for admission, checking that it matches the active ID. The invisible placeholder must not count as a visible overlay in `trackReloadActivity` or prevent auto-reload or Move. Keep the two visible screens on the tracked context. Own one `done` callback and close it on the last waiting decision's answer, withdrawal, editing `waiting` to false, a new agent run, or teardown. Fence opening by activation so an answer racing with the async overlay factory cannot resurrect the blocked state. Emit the bus event in `onHandle` only if that source is still current. Use `done()` to release only this source, never `Terminal.setProgramStatus({ state: "clear" })`. Gate the blocker on `ports.piVersion` being at least 1.5.0 and the TUI capability; an unknown or older host keeps a usable UI without the flag. The Herdr adapter already consumes OSC; make no new Herdr mount or remote panel integration.
- [ ] **Run green:** Repeat both Task 9 commands. Expect native focus and non-decision status to survive teardown, and one blocked transition when a session really waits.
- [ ] **Commit:** `feat(decisions): flag an idle session waiting for a choice` with `Release-note: Herdr flags sessions waiting for a decision.`

### Task 10: Open the Status screen

**Files:** Create `packages/ui/src/decisions/status-screen.ts` and `packages/host/src/decisions/status-screen.ts`. Modify `packages/ui/src/{icons,index}.ts`, `packages/host/src/decisions/{config,screens}.ts`, and `packages/host/src/control.ts` and `packages/ui/src/screens/config-schema.ts`. Test `packages/ui/src/decisions/status-screen.test.ts` and `packages/host/src/decisions/screens.test.ts`.

**Interfaces:** `new StatusScreen(ports: StatusScreenPorts)` implements `Component`, `refresh(): void`, and `dispose(): void`. Ports give `readStatus(): StatusView | null`, `readOpen(): readonly { id: DecisionId; title: string }[]`, `previousView: StatusSeenSnapshot | undefined`, `openDecision(id: DecisionId): void`, `close(): void`, `height(): number`, `now(): number`, `requestRender(): void`, `theme: ThemeAdapter`, `projectPath: string`, and `sessionName: string`. `StatusSeenSnapshot` holds the previous headline, section bullet texts, and waiting decision IDs and titles; compare within each section. `DecisionScreens` adds `openStatus(): void` and returns up to two `DockLink`s.

- [ ] **Red:** Add `shows the current report and new items since the last view`, `opens the selected waiting decision`, and extend `screens.test.ts` to click both real dock targets and test status age, empty/current states, and config. Cover widths 80 and 120, `Waiting on you` derived from all open rows, removal on answer, stale older version, no prior baseline, more than five updates after last view, and visible marks after reload. Check wheel and PgUp/PgDn, the keyboard path to a waiting decision, and shortcut collision recovery.

```ts
expect(statusRows).toContain("Status · updated 12m ago");
expect(statusRows).toContain("Waiting on you");
expect(waitingRows).toEqual(["Cache strategy", "Release timing"]);
expect(markedNew).toEqual(["Check the release path."]);
expect(openedDecision).toBe("D2");
expect(afterAnswer).not.toContain("Release timing");
expect(statusDockRow.trimEnd()).toMatch(/status · 12m ago$/);
```

- [ ] **Run red:** `npm test -- packages/ui/src/decisions/status-screen.test.ts --maxWorkers=1` and `npm test -- packages/host/src/decisions/screens.test.ts --maxWorkers=1`. Expect no Status component and no status link in the dock.
- [ ] **Implement the screen:** Reuse `ReaderPane` for the full body, with ↑/↓, Enter and click for waiting links. Render the headline, Done, Now, Next, Waiting on you, and Risks in that order. Show empty sections without invented bullets. If there is no report, show `No status report yet.` and still list open decisions. Use the session's project path and name in the header. Compute Waiting on you from the same open rows as the Decisions screen, not from report JSON, and update it while the screen is open. Capture and persist the seen baseline at open with `pi.appendEntry("spider.status-seen", { sessionId, snapshot })`; consult newest matching entry, even if that report version has been pruned. On cross-navigation, close Status with `done()` and then open Decisions with the selected id. Retain the chat draft and cursor. Subscribe and redraw on committed changes. For age use `just now` under one minute, elapsed whole minutes up to one hour, then whole hours or days. Share the age formatter between the screen and dock. While a report is shown, request redraw at the next age boundary, then cancel on shutdown. Add `status: { text: "≡", nerd: "\u{F0219} " }`, the dim status link, `/status`, and `decisions.statusKey`. If both shortcut settings resolve to the same key, keep Decisions on its key and suppress the Status shortcut with one diagnostic. Configured shortcuts take effect on `/reload`. Use `restart: true` for both shortcut descriptors in the config schema. Leave both links and commands available.
- [ ] **Run green:** Repeat both Task 10 commands. Expect both dock targets to work and Waiting on you to track open decisions.
- [ ] **Commit:** `feat(status): open the session report and its waiting items` with `Release-note: Open the session report from the agent dock.`

### Task 11: Ship Ketchup, guidance, and the README capture

**Files:** Modify `packages/host/src/extension.ts`, `packages/superpowers/src/agentsmd-content.ts`, `packages/pstack/skills/ketchup/SKILL.md`, and `README.md`. Create `scripts/capture-decisions-readme.mjs` and `docs/assets/readme/decisions-status.png`. Test `packages/ui/src/decisions/status-screen.test.ts`, `packages/superpowers/src/__tests__/agentsmd-content.test.ts`, `packages/pstack/src/__tests__/skills-guard.test.ts`, and `packages/host/src/__tests__/readme.test.ts`.

**Interfaces:** Render the staged data through Task 10's `StatusScreen` and Task 6's `DecisionScreen`, without a provider or a shell session. Assert packaging through the existing root manifest; the capture is not a package dependency or an installed executable.

- [ ] **Red:** Add `reads status and decisions before gathering chat` for Ketchup, `directs agents to update status after milestones` for the managed block, and `shows a staged session report and credits rpiv` for the README. Check that the README includes the new PNG with descriptive alt text and excludes it from the npm pack list. Use the existing test's repo-relative direct file reads for selector coverage.

```ts
expect(firstGatherStep).toMatch(/status.*view[\s\S]*ask.*list/);
expect(buildSpiderBlock()).toMatch(/update the status report.*milestone/i);
expect(buildSpiderBlock().length).toBeLessThanOrEqual(8500);
expect(readme).toContain("rpiv-ask-user-question");
expect(pngSignature.toString("hex")).toBe("89504e470d0a1a0a");
expect(packedFiles).not.toContain("docs/assets/readme/decisions-status.png");
```

- [ ] **Run red:** `npm test -- packages/superpowers/src/__tests__/agentsmd-content.test.ts --maxWorkers=1`; `npm test -- packages/pstack/src/__tests__/skills-guard.test.ts --maxWorkers=1`; `npm test -- packages/host/src/__tests__/readme.test.ts --maxWorkers=1`. Expect no status guidance in AGENTS, no initial Ketchup calls, and no image or credit in the README.
- [ ] **Ship the instructions:** In the tool description and AGENTS block say `Update the status report when a long task starts, after each milestone, and when asked for progress. Answer progress questions from the report. Use plain words and short bullets, without hashes or jargon.` Keep the 8500-character cap. In `packages/pstack/skills/ketchup/SKILL.md`, make the first gather instruction read `First call spider with action: "status", op: "view", then action: "ask", op: "list". Use the current report and the open decisions to ground the catch-up and waiting items before reading the rest of the chat.` Do not write a report from this read-only skill. If there is no report, keep the existing catch-up workflow. Pin call order in `skills-guard.test.ts` by reading the `ketchup/SKILL.md` source. The root `package.json` already ships `packages/pstack/skills` through `pi.skills` and `files`, and the existing resource discovery and packaging tests cover it. No copy, new skill registration, or install step.
- [ ] **Capture staged demo data:** In the Status test add `captures the staged README decisions demo` using the real screen components, an in-memory terminal, `~/code/shop-api`, `spiderman`, `Cache strategy` and `Release timing`, and a fixed 12-minute age. Export `{ decisions: string[], status: string[] }` of decorated 120-column rows only when `SPIDER_DECISIONS_CAPTURE` is set. Build `scripts/capture-decisions-readme.mjs <rows-json> <png>` to turn the colored rows into escaped fixed-cell HTML and capture both screens in a single PNG. If `scripts/readme-assets/render.mjs` (the README visuals generator) exists on the base, add a decisions scene to it instead of creating a second script, and follow its font and browser handling. Otherwise use the existing Playwright dependency with headless Edge and `--use-mock-keychain --password-store=basic --no-first-run --disable-sync`, with a user-data-dir under `.spider/scratch`. One page render is within the Mac's load rules. Use a staged font or text icon style, not machine-specific font paths or a new packaged font.

```bash
mkdir -p .spider/scratch/decisions-readme
SPIDER_DECISIONS_CAPTURE="$PWD/.spider/scratch/decisions-readme/rows.json" \
	npm test -- packages/ui/src/decisions/status-screen.test.ts --maxWorkers=1 -t 'captures the staged README decisions demo'
node scripts/capture-decisions-readme.mjs .spider/scratch/decisions-readme/rows.json docs/assets/readme/decisions-status.png
```

- [ ] **Place the README content:** If `docs/readme-pitch` has landed, add `### Ask for a decision without stopping work` under `## What spider does` and the rpiv bullet under `## Credits and licenses`. If it has not, put the section under `## What spider adds` and add a `## Credits` section immediately before `## License`. Use this credit in either layout: `[rpiv-ask-user-question](https://github.com/juicesharp/rpiv-mono/tree/main/packages/rpiv-ask-user-question) by juicesharp (MIT), for the question format, validation rules, and option widgets.` Link `NOTICE.md`. Describe clicking the links, the two shortcuts and their settings, and how the agent continues or waits. Reference the new PNG only; do not assume the pitch branch's images exist or land as part of this PR.
- [ ] **Run green:** Repeat the three Task 11 commands and `npm test -- packages/ui/src/decisions/status-screen.test.ts --maxWorkers=1` sequentially. Expect the same open decisions to drive the screen and Ketchup, and the README to reference the staged PNG. Check the capture against the screen layouts off the Mac, without opening files for the user.
- [ ] **Commit:** `docs(status): explain decisions and show a staged report`.

**Phase 3 gate.** Rerun Tasks 8–11 files one by one plus `npm test -- packages/superpowers/src/__tests__/packaging.test.ts --maxWorkers=1` and `npm test -- packages/host/src/__tests__/resources-discover.test.ts --maxWorkers=1` on CI for package artifacts. Run the committed inventory check and confirm the selected PR CI includes the skill-content and README tests. Require GitHub's full compile, typecheck, tests, and build for the final stacked head, and PR CI after targeting `main`. Review the PNG against the staged render, and check `NOTICE.md` and the README credit against the upstream license.

## Risks and open questions

| Risk or question | Recommendation |
| --- | --- |
| Pi has no send acknowledgment or transactional bridge to SQLite. After a crash, a queue acceptance prior to append is indistinguishable from no acceptance. | Define the receipt as Pi's persisted custom message. Serialize sends per activation and deduplicate by native session and answer identity. Test both sides of append. Do not promise exactly-once provider processing or recovery from a torn transcript. If the real Pi test cannot observe a receipt before retry, stop and settle an upstream acknowledgment API rather than setting `delivered_at` optimistically. |
| If the same native session is open in two live Pi processes, both can send the same answer. | Support only one admitted writer per native session. |
| A session moves to another machine. | Support local resume in these PRs. Keep decision tables out of Roam capture. Status and open decisions do not follow a session to another machine. Revisit this separately if cross-machine persistence is required. |
| Some terminals send composed characters for Option keys unless Option acts as Meta, which affects every Alt shortcut. | Keep the link and slash fallbacks, and document remapping. Do not patch host keybindings on behalf of the user. |
| A hidden blocker uses Pi's documented custom UI contract, but older hosts can accept the `custom` call and ignore `blocked`. | Use the scoped feature on Pi 1.5, verify the existing status adapter preserves it, and degrade without a blocker on older or noninteractive hosts. Do not emulate it with a competing OSC writer. |
| `docs/readme-pitch` is not present in the implementation base and references images not tracked at its current tip. | Make the credit and new image work in either README layout. Reapply the credit during integration if the pitch lands out of order. |
