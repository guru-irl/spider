# Space icon picker implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a sharp-cornered 8-column space icon picker overlay backed by 200 curated Lucide 1.81.0 outline SVGs, persisted in Herdr's `shared("space.icons")` and rendered across Spaces, Agents, Go to, and the right-click space menu.

**Architecture:** Vendor 200 normalized monochrome Lucide 1.81.0 SVGs plus catalog metadata and license into `packages/herdr/assets/space-icons/`, staged as a single managed mod `mods/spider-space-icons/`. Export `SPACE_ICON_IDS` and `spaceIconPath()` from `packages/herdr/assets/shared/look.js` so `spider-spaces`, `spider-agents`, and `spider-picker` resolve custom icons safely from that one SVG directory and fall back to geometric shapes on missing or invalid entries. Update Spaces A (`0.1.13`, `0.1.16`, `0.1.18`) and Spaces B look recipes, setup/doctor staging in `packages/host/src/herdr/ports.ts`, and packaging metadata.

**Tech Stack:** Node ESM JavaScript for Herdr mods, TypeScript for setup/doctor/tests, Vitest, GPUI Kit/Base mod APIs (`View`, `div`, `svg`, `v_flex`, `h_flex`, `InputState`, `Input`, `TextView`), Lucide 1.81.0 SVGs (ISC + Feather MIT).

**Spec:** `docs/superpowers/specs/2026-12-05-space-icon-picker-design.md`

## Global constraints

- Sharp corners everywhere: `rounded(0)` on every container, cell, button, input, and popup; `frame: "none"` in `mod.json`.
- Monochrome outline icons only: normalized 24x24 Lucide 1.81.0 SVGs with `fill="none"` and `stroke="currentColor"`, no `<script>` tags, no external URLs, no inline colors.
- Font: `CaskaydiaCove Nerd Font` default (respecting configured `fonts.body` / `fonts.paths` when provided).
- Zero Herdr binary changes: use only existing GPUI and Herdr mod APIs present in `packages/herdr/src/__tests__/fixtures/mod-api.json`.
- Zero new runtime npm dependencies: Lucide icons are vendored at commit time via `scripts/vendor-space-icons.mjs`.
- Never edit stock Herdr 0.1.12/0.1.13/0.1.16/0.1.18 fixture files or `sourceHashes`; all look edits go in Spider recipes (`spaces-a-sidebar/*`, `spaces-a-goto/*`, `patches.json`, `cross-machine-patches.json`).
- Public repository hygiene: no internal hostnames, no local home paths, no internal tool names. Use `.invalid` hostnames in tests and examples.
- Follow `TEST-LESSONS.md` (T1-T12) on every new or edited test.

## Review focus

1. **Tampered or corrupt `shared("space.icons")` values.** A user or external tool writes `null`, an array, a number, `../chrome/x`, or an unknown string into `shared.json`: `spaceIconPath` must fall back silently to the automatic shape and never build a traversal path, and `pruneSpaceIcons` must recover a clean plain object without throwing.
2. **Offline or asleep remote machine preservation.** When a user picks an icon for a local space while a remote machine is disconnected or loading (`layout !== "ready"`), `pruneSpaceIcons` must retain all entries keyed by `<offline-machine>/...` while removing deleted spaces belonging to local or `"ready"` remote machines.
3. **Expanded icon click vs row drag and select.** Clicking `space-icon-<id>` in an expanded local or remote row must call `stop_propagation()` on `on_mouse_down("left")` and `on_click`, never setting `this.pressed`, never firing `space.select` or `space.move`, and opening `spider-space-icons` with `{ spaceId, spaceName, fallbackShape }`. Clicking the icon in collapsed mode must still call `space.select`.
4. **Partial last row and empty search keyboard navigation.** When filtering leaves 10 icons (rows of 8 + 2) or 0 icons, `Down`/`Up`/`Left`/`Right` must clamp cleanly without producing `NaN`, out-of-bounds indices, or crashing; `Enter` on 0 matches must be a no-op and must not close or write `shared("space.icons")`.
5. **Re-opening on a space with a custom icon and resetting to Auto shape.** Opening the picker for a space that already has a saved custom icon highlights that icon initially (and scrolls it into view if below row 6); clicking **Auto shape** deletes only that space's key from `shared("space.icons")`, preserves other spaces' icons, and closes the overlay.

---

### Task 1: Vendor 200 curated Lucide 1.81.0 icons, catalog, and shared resolver

**Files:**
- Create: `scripts/vendor-space-icons.mjs`
- Create: `packages/herdr/assets/space-icons/LICENSE-LUCIDE.txt`
- Create: `packages/herdr/assets/space-icons/catalog.js`
- Create: `packages/herdr/assets/space-icons/icons/<200-icons>.svg`
- Modify: `packages/herdr/assets/shared/look.js`
- Modify: `packages/herdr/assets/shared/look.d.ts`
- Modify: `NOTICE.md`
- Modify: `package.json`
- Test: `packages/herdr/src/__tests__/space-icons-catalog.test.ts`

**Interfaces:**
- Produces in `packages/herdr/assets/space-icons/catalog.js`:
  - `export const SPACE_ICON_CATALOG: readonly { readonly id: string; readonly tags: readonly string[] }[]` (exactly 200 entries)
  - `export const SPACE_ICON_IDS: ReadonlySet<string>`
- Produces in `packages/herdr/assets/shared/look.js` (and `look.d.ts`):
  - `export const SPACE_ICON_IDS: ReadonlySet<string>` (exact 200 curated kebab-case IDs)
  - `export function spaceIconPath(spaceId: string, identities: Map<string, { shape: string }>, customIcons?: unknown, options?: { fallbackMod?: string }): string`
- Produces in `scripts/vendor-space-icons.mjs`:
  - CLI `node scripts/vendor-space-icons.mjs --source <extracted-lucide-dir>` (and `--check` mode verifying catalog/look.js sync without needing the source dir).

- [ ] **Step 1: Write failing catalog and resolver test**
  Create `packages/herdr/src/__tests__/space-icons-catalog.test.ts` testing:
  - `SPACE_ICON_CATALOG` has length 200, unique kebab-case IDs (`/^[a-z0-9-]+$/`), non-empty tags arrays.
  - Every ID in `SPACE_ICON_CATALOG` has a matching `packages/herdr/assets/space-icons/icons/<id>.svg`, and no extra uncataloged `.svg` files exist in `icons/`.
  - Every SVG has `viewBox="0 0 24 24"`, `fill="none"`, `stroke="currentColor"`, no HTML comments, no `class=`, no `<script`, no `http://` or `https://` except `xmlns="http://www.w3.org/2000/svg"`.
  - `LICENSE-LUCIDE.txt` exists and contains both `ISC License` and `The MIT License (MIT)`.
  - `SPACE_ICON_IDS` in `shared/look.js` equals `SPACE_ICON_IDS` in `space-icons/catalog.js`.
  - `spaceIconPath` returns `mods/spider-space-icons/icons/<id>.svg` for valid custom IDs, falls back to `mods/${fallbackMod}/space-${shape}.svg` for missing, unknown, traversal (`../chrome/x`), array, null, or number values, and defaults `fallbackMod` to `'spider-agents'`.
- [ ] **Step 2: Run test to verify red**
  Run `npx vitest run --maxWorkers=1 packages/herdr/src/__tests__/space-icons-catalog.test.ts` (expect FAIL: missing files/exports).
- [ ] **Step 3: Write `scripts/vendor-space-icons.mjs` and generate the 200 curated icons**
  Curated 200 icons verified present in Lucide 1.81.0 (`lucide-1.81.0/package/`), using `life-buoy`, `watch`, `waypoints` (verified exact Lucide 1.81.0 filenames). Normalize SVGs, write `icons/*.svg`, `catalog.js`, `LICENSE-LUCIDE.txt`, and update `SPACE_ICON_IDS` + `spaceIconPath` in `packages/herdr/assets/shared/look.js` and `look.d.ts`. Add Lucide Icons notice to `NOTICE.md`. Update `package.json` (`"license"` adds `AND ISC`, `"files"` adds `"packages/herdr/assets/space-icons"`).
- [ ] **Step 4: Run catalog test 3x and `--check`**
  Run `node scripts/vendor-space-icons.mjs --check` and run `space-icons-catalog.test.ts` (expect PASS).

---

### Task 2: Space icon picker pure model (`model.js`) and popup View (`main.js`, `mod.json`)

**Files:**
- Create: `packages/herdr/assets/space-icons/model.js`
- Create: `packages/herdr/assets/space-icons/main.js`
- Create: `packages/herdr/assets/space-icons/mod.json`
- Test: `packages/herdr/src/__tests__/space-icons-model.test.ts`
- Test: `packages/herdr/src/__tests__/space-icons-view.test.ts`

**Interfaces:**
- Consumes: `SPACE_ICON_CATALOG`, `SPACE_ICON_IDS` from `./catalog.js`; `italicName` from `./shared/italic.js`.
- Produces in `packages/herdr/assets/space-icons/model.js`:
  - `export const GRID_COLUMNS = 8`
  - `export function filterSpaceIcons(catalog, query)` -> matching entries ranked: exact ID match > ID startsWith > ID includes > tag startsWith > tag includes > multi-token all-match across ID + tags; empty/whitespace query returns catalog in original curated order.
  - `export function moveGridIndex(current, key, total, columns = GRID_COLUMNS)` -> clamped next index (`'left' | 'right' | 'up' | 'down'`), returning `-1` when `total === 0`.
  - `export function pruneSpaceIcons(currentMap, spaces, machines, validIds)` -> clean plain object preserving valid live entries and offline remote entries (`id.includes('/')` where machine prefix is not in `readyMachines`), dropping deleted local and deleted ready-remote entries, handling corrupt/non-object `currentMap`.
  - `export function applySpaceIconSelection(currentMap, spaceId, iconId, spaces, machines, validIds)` -> pruned map with `spaceId` set to `iconId` (if valid) or deleted (if `iconId === null`).
- Produces in `packages/herdr/assets/space-icons/mod.json`:
  - `{ "place": "none", "title": "Space icon", "overlay": { "kind": "popup", "width": 344, "height": 396, "frame": "none" } }`
- Produces in `packages/herdr/assets/space-icons/main.js`:
  - `export default class SpaceIconPicker extends View` accepting overlay props `{ overlay, spaceId, spaceName, fallbackShape, fonts }`.
  - Uses only strict mod-api methods (`View`, `div`, `svg`, `v_flex`, `h_flex`, `InputState`, `Input`, `TextView`, `herdr.*`), sharp `rounded(0)` on every node, 8-column grid with virtualized or scrolled rows in a 224 px viewport, mouse-wheel scroll, keyboard `left`/`right`/`up`/`down`/`enter`/`escape`, hover preview in footer, **Auto shape** reset button, and zero side effects when `herdr.checking?.()` is true.

- [ ] **Step 1: Write failing model and view tests**
  Create `space-icons-model.test.ts` (ranking, multi-word queries, empty queries, partial last row navigation, empty list navigation, pruning with offline vs ready remote machines, corrupt input recovery) and `space-icons-view.test.ts` (using `strict-mod-api.mjs` `createUiModules()`: sharp corners check on every node, initial highlight on saved icon, search filtering + count update + scroll reset, arrow navigation + Enter save + close, click save + close, **Auto shape** reset deletes only target space + closes, Esc closes without writing, 0 matches shows `"No matching icons"` and Enter is a no-op, `checking()` mode does zero writes/focus).
- [ ] **Step 2: Run tests to verify red**
  Run both test files (expect FAIL).
- [ ] **Step 3: Implement `model.js`, `main.js`, and `mod.json`**
  Keep `main.js` self-contained using `./model.js`, `./catalog.js`, and `./shared/italic.js` (so imports resolve inside `mods/spider-space-icons/`).
- [ ] **Step 4: Run model and view tests**
  Verify both pass with vitest.

---

### Task 3: Wire Spaces, Agents, Go to picker, and right-click menu recipes (0.1.13, 0.1.16, 0.1.18 + Spaces B)

**Files:**
- Modify: `packages/herdr/assets/picker/main.js`
- Modify: `packages/herdr/assets/look/spaces-a-sidebar/spaces-0.1.13.json`
- Modify: `packages/herdr/assets/look/spaces-a-sidebar/spaces-0.1.16.json`
- Modify: `packages/herdr/assets/look/spaces-a-sidebar/spaces-0.1.18.json`
- Modify: `packages/herdr/assets/look/spaces-a-sidebar/agents-0.1.13.json`
- Modify: `packages/herdr/assets/look/spaces-a-sidebar/agents-0.1.16.json`
- Modify: `packages/herdr/assets/look/spaces-a-sidebar/agents-0.1.18.json`
- Modify: `packages/herdr/assets/look/spaces-a-goto/menu-0.1.13.json`
- Modify: `packages/herdr/assets/look/spaces-a-goto/menu-0.1.16.json`
- Modify: `packages/herdr/assets/look/spaces-a-goto/menu-0.1.18.json`
- Regenerate via compose scripts: `packages/herdr/assets/look/patches.json`, `packages/herdr/assets/look/cross-machine-patches.json`
- Test: `packages/herdr/src/__tests__/spaces-a-sidebar.test.ts`
- Test: `packages/herdr/src/__tests__/spaces-a-agents-view.test.ts`
- Test: `packages/herdr/src/__tests__/spaces-a-picker-view.test.ts`
- Test: `packages/herdr/src/__tests__/spaces-a-goto-send-back-view.test.ts`

**Interfaces:**
- Consumes: `spaceIconPath` from `./shared/look.js` (or `../shared/look.js` in `assets/picker/main.js`).
- Opens overlay: `openOverlay({ mod: "spider-space-icons", kind: "popup", width: 344, height: 396, props: { spaceId, spaceName, fallbackShape } })`.

Details per consumer:
1. **`spider-spaces` (`spaces-0.1.{13,16,18}.json`):**
   - `a-spaces-imports`: import `assignSpaceIdentities, spaceIconPath` from `./shared/look.js`.
   - `a-spaces-row-identity`: keep 3-line anchor unchanged! Replace with `const identities = assignSpaceIdentities(spaces()); const shape = identities.get(w.id)?.shape ?? "triangle"; const iconPath = spaceIconPath(w.id, identities, shared("space.icons"));`.
   - `a-spaces-avatar`: render interactive 44 px icon slot `h_flex().id(\`space-icon-${w.id}\`).w(SPACE_SLOT).h(SPACE_ROW).flex_none().items_center().justify_center().cursor_pointer().hover(s => s.bg(t.hover)).tooltip("Change icon").on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); }).on_mouse_up("left", (_e, cx) => { cx.stop_propagation(); }).on_click((_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "spider-space-icons", kind: "popup", width: 344, height: 396, props: { spaceId: w.id, spaceName: w.name, fallbackShape: shape } }); }).child(svg(iconPath).size(14).flex_none().text_color(on ? t.foreground : t.muted))`.
   - `remoteSpace(w, t, collapsed)` in `a-spaces-flat`: compute `identities`, `shape`, `iconPath = spaceIconPath(w.id, identities, shared("space.icons"))`. In expanded mode (`!collapsed`), the 44 px icon slot gets `id(\`space-icon-${w.id}\`)`, `h(SPACE_ROW)`, `cursor_pointer()`, `hover(s => s.bg(t.hover))`, `tooltip("Change icon")`, `on_mouse_down("left", (_e, cx) => cx.stop_propagation())`, `on_click((_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "spider-space-icons", kind: "popup", width: 344, height: 396, props: { spaceId: w.id, spaceName: w.name, fallbackShape: shape } }); })`. In collapsed mode (`collapsed`), render plain centered 44 px slot with `svg(iconPath)` so clicks still fall through to `space.select`. Note: update the existing `remoteSpace` test in `spaces-a-sidebar.test.ts` only if needed — check whether `Object.keys(row.events)` still equals `['on_click']` (yes, the icon slot is a child node, not the row itself!).
   - `compact({ w }, t)` in `a-spaces-compact`: use `spaceIconPath(w.id, assignSpaceIdentities(spaces()), shared("space.icons"))` and keep clicking `space.select`.
2. **`spider-agents` (`agents-0.1.{13,16,18}.json`):**
   - `a-agents-imports`: import `assignSpaceIdentities, spaceIconPath, threadKeylines` from `./shared/look.js`.
   - Add a patch `a-agents-space-icon` replacing `const spaceIcon = (id, name) => {\n      const identity = spaceIdentities.get(id);\n      return svg(\`mods/spider-agents/space-${identity.shape}.svg\`).size(14).flex_none().text_color(t.muted).tooltip(name);\n    };` with `const spaceIcon = (id, name) => svg(spaceIconPath(id, spaceIdentities, shared("space.icons"))).size(14).flex_none().text_color(t.muted).tooltip(name);`.
   - In `a-agents-heading`: update the space-heading icon condition from `g.members[0]?.space` to `const headingSpace = g.members[0]?.space ?? g.parked?.[0]?.space;` and `spaceIdentities.has(headingSpace)` so parked-only space headings also render custom icons!
3. **`spider-picker` (`assets/picker/main.js`):**
   - Import `assignSpaceIdentities, spaceIconPath` from `../shared/look.js`.
   - Replace `svg(\`mods/spider-picker/space-${this.spaceIdentities.get(row.space)?.shape ?? 'triangle'}.svg\`)` with `svg(spaceIconPath(row.space, this.spaceIdentities, herdr.shared?.('space.icons'), { fallbackMod: 'spider-picker' }))`.
4. **`spider-menu` (`menu-0.1.{13,16,18}.json`):**
   - Add `a-menu-space-icon-item`: anchor `["Rename", "space.rename", { id: tg.id }],` -> add `["Change icon", "space-icon", { spaceId: tg.id, spaceName: spaces().find((s) => s.id === tg.id)?.name ?? "" }],` right after it.
   - Add `a-menu-space-icon-glyph`: handle `command === "space-icon"` in `menuIcon` returning `"shapes"` or `"sparkles"` — wait: check which SVG files exist in `mods/workspace-chrome/`! Use `"layers"` (verified present in 0.1.13/0.1.16/0.1.18 `workspace-chrome/layers.svg` and sharp icons).
   - Update `a-menu-remote-park` (or add a clean branch before `else run(...)`): handle `it[1] === "space-icon"` by calling `openOverlay({ mod: "spider-space-icons", kind: "popup", width: 344, height: 396, props: it[2] })`. Careful: Spaces B (`0.1.18.json` etc.) has `b-menu-captured-action` anchoring on `/* spider-look:a-menu-remote-park */else if (it[1] === "terminal.park"...`! So do NOT alter `a-menu-remote-park`'s text; instead add a separate patch `a-menu-space-icon-action` anchored on `if (it[1] === "worktree")` (replacing it with `if (it[1] === "space-icon") openOverlay({ mod: "spider-space-icons", kind: "popup", width: 344, height: 396, props: it[2] });\n    else if (it[1] === "worktree")`). That keeps every Spaces B anchor 100% intact!
   - Also add `a-menu-row-square`: anchor `.rounded(7)` -> `.rounded(0)` on `spider-menu` rows.
   - Check `new-menu` in Spaces B (`scripts/spaces-b-fragments/0.1.{13,16,18}.json`): add `b-new-menu-row-square` anchoring `.rounded(7)` -> `.rounded(0)`.
   - Recompose recipes: `node scripts/compose-spaces-a.mjs && node scripts/compose-spaces-b.mjs --write`, then `--check` on both.

- [ ] **Step 1: Add failing consumer tests**
  - `spaces-a-sidebar.test.ts`: test custom icon rendering in local expanded, remote expanded, and collapsed rows; invalid custom icon fallback; clicking `space-icon-s1` and `space-icon-r1` when expanded stops propagation, opens `spider-space-icons`, and does not trigger `space.select` or `space.move`; clicking collapsed row still selects.
  - `spaces-a-agents-view.test.ts`: test custom icon on space headings (live and parked-only) and priority-view inline space icon; invalid icon fallback.
  - `spaces-a-picker-view.test.ts`: test custom icon on Go to space rows from `herdr.shared('space.icons')` and fallback when invalid/absent.
  - `spaces-a-goto-send-back-view.test.ts`: test **Change icon** item appears in space menu on 0.1.13, 0.1.16, and 0.1.18, uses sharp `.rounded(0)` rows, and opens `spider-space-icons` with `{ spaceId, spaceName }`.
- [ ] **Step 2: Run tests to verify red**
- [ ] **Step 3: Implement consumer patches and recompose Spaces A + B**
  Run `node scripts/compose-spaces-a.mjs && node scripts/compose-spaces-b.mjs --write`, then `node scripts/compose-spaces-a.mjs --check && node scripts/compose-spaces-b.mjs --check`.
- [ ] **Step 4: Run all consumer and recipe tests**
  Run `spaces-a-sidebar.test.ts`, `spaces-a-agents-view.test.ts`, `spaces-a-picker-view.test.ts`, `spaces-a-goto-send-back-view.test.ts`, `spaces-a-look.test.ts`, `look-patches.test.ts`.

---

### Task 4: Setup staging, doctor verification, and packaging checks

**Files:**
- Modify: `packages/host/src/herdr/ports.ts`
- Modify: `packages/herdr/src/__tests__/spaces-a-install-assets.test.ts`
- Modify: `packages/herdr/src/__tests__/look-asset-packaging.test.ts`
- Modify: `packages/host/src/__tests__/herdr-setup-production-rollback-verification.test.ts`
- Modify: `packages/herdr/src/__tests__/packaging.test.ts`
- Modify: `packages/herdr/e2e/fixtures/spaces-a-inputs.ts`

**Interfaces:**
- `spaceIconsFiles(appHome)` in `packages/host/src/herdr/ports.ts`:
  - Stages every file in `packages/herdr/assets/space-icons/` (recursively via `assetFiles`, which handles `icons/*.svg`, `catalog.js`, `model.js`, `main.js`, `mod.json`, `LICENSE-LUCIDE.txt`) plus `shared/italic.js` and `shared/look.js` into `mods/spider-space-icons/`.
  - Note: verify `assetFiles()` in `ports.ts` handles nested directories (`icons/*.svg`)!
  - Register `'space-icons'` in `modNames(...)`, exclude `'spider-space-icons'` from the bulk `feed.js/open-failure.js/presentations.js` shared copy loop (since `spaceIconsFiles` stages only `shared/italic.js` and `shared/look.js`, matching `railFiles`!), add `'spider-space-icons'` to doctor `item === 'mods'` staging, `managedRoots`, and `loadingUnavailable(...)`.
  - Check `herdr-setup-production-rollback-verification.test.ts` expected `mods` warning list (add `'spider-space-icons'`).
  - Update `spaces-a-install-assets.test.ts` so `spider-space-icons` assets (including `icons/rocket.svg`, `catalog.js`, `model.js`, `main.js`, `mod.json`, `LICENSE-LUCIDE.txt`, `shared/italic.js`, `shared/look.js`) are verified staged with resolvable imports and passing doctor inspection (and check rollback cleans up `mods/spider-space-icons`).
  - Update `look-asset-packaging.test.ts` and `packaging.test.ts` to assert `packages/herdr/assets/space-icons/main.js`, `model.js`, `catalog.js`, `mod.json`, `LICENSE-LUCIDE.txt`, and `icons/rocket.svg` are packed in `pnpm pack`.

- [ ] **Step 1: Inspect `assetFiles` in `packages/host/src/herdr/ports.ts` and write failing install/doctor/packaging tests**
- [ ] **Step 2: Implement `spaceIconsFiles` staging and doctor tracking in `ports.ts` + `spaces-a-inputs.ts`**
- [ ] **Step 3: Run setup, doctor, rollback, and packaging tests**
  Run `spaces-a-install-assets.test.ts`, `spaces-a-install.test.ts`, `herdr-setup-production-rollback-verification.test.ts`, `look-asset-packaging.test.ts`, plus `pnpm run typecheck` once.

---

### Task 5: Wave review, fix round, 3x test proof, and live deploy readiness

- Run full single-wave Opus security + correctness review (`github-copilot/claude-opus-5.5`, `context: "fresh"`, read-only) on a frozen clone/diff.
- Address all Critical and Important findings in one fix round.
- Run every new and changed test file **3 times each**, one at a time, recording slowest case vs timeout and TEST-LESSONS rules checked.
- Run `pnpm run typecheck` once, `pnpm run build`, `node scripts/compose-spaces-a.mjs --check`, `node scripts/compose-spaces-b.mjs --check`, `node scripts/vendor-space-icons.mjs --check`, and `pr-text-check.sh` + `added-lines-gate.sh`.
- Open PR on `guru-irl/spider`, watch CI + Copilot review, resolve any threads, merge when green, and prepare look18 / live deploy.
