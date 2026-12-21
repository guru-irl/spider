# Space icon picker design

Date: 2026-12-05
Status: Draft for user review
Decision: D34, Option A (compact 8-column grid)

## Goal

Users can replace any Herdr space's automatic geometric shape with a monochrome outline icon chosen from 200 curated Lucide 1.81.0 icons, searched by name or tag. Selections persist across Herdr restarts and update the Spaces sidebar, Agents space headings, and the Go to picker immediately.

## User experience

### Opening the picker

1. **Expanded Spaces sidebar (local and remote rows).** Click the 44 px leading icon slot to open the icon picker overlay for that space. Clicking the icon slot does not switch the active space or start a row drag. Hovering the icon slot shows a `t.hover` background and the tooltip "Change icon". Clicking anywhere else on the row keeps its existing behavior: select the space, drag-reorder local spaces, or open the right-click menu.
2. **Right-click space menu (local spaces).** `spider-menu` adds a **Change icon** item right after **Rename**. Clicking **Change icon** opens the same icon picker overlay for that space.
3. **Collapsed 44 px rail.** Clicking a space icon in the collapsed rail still selects that space. The rail does not open the icon picker, so narrow-sidebar switching stays a single click.

### Layout (Option A: compact 8-column grid)

The picker opens as a sharp-cornered popup overlay (`mod: "spider-space-icons"`, `kind: "popup"`, `width: 344`, `height: 396`, `frame: "none"` in `mod.json`). It matches Spider's dark neutral surface (`#161618`, 1 px `#58585b` border, `rounded(0)` on every element, `CaskaydiaCove Nerd Font`):

- **Header.** Shows "Icon for " plus the italic space name on the left, and an **Esc** button on the right.
- **Search bar.** Auto-focused `Input` with `mods/spider-chrome/search.svg`, placeholder `"Search 200 icons…"`, and a live match count on the right (such as `"200"` or `"14"`). Typing filters the catalog by icon ID and tags, resets scroll to the top, and moves the highlight to the first matching icon.
- **8-column scrollable icon grid.** Each row holds 8 cells (36 by 34 px each, 4 px gap, 16 px monochrome outline SVG centered inside). The viewport is 224 px tall, showing 6 rows (48 icons) at once with mouse-wheel scrolling and keyboard scroll-follow.
  - The space's currently saved custom icon gets an accent outline and tint (`t.accent` border and `#ffffff18` background).
  - The keyboard-focused or hovered cell gets `#ffffff14` fill and `t.foreground` icon color.
  - If a query matches nothing, the grid area shows `"No matching icons"` and Enter does nothing.
- **Footer.** The left side shows a 14 px preview SVG, the highlighted icon's name, and up to two tags when space permits. If no cell is highlighted, it shows the space's automatic shape name. The right side holds an **Auto shape** reset button (muted if the space already uses its automatic shape). Clicking **Auto shape** clears the space's custom icon and closes the overlay.

### Keyboard navigation

- Typing filters immediately while focus stays in the search input.
- `Left` and `Right` move the highlight by 1 cell. `Up` and `Down` move by 8 cells (one row), clamping at the first and last matching icon.
- `Enter` saves the highlighted icon to `shared("space.icons")` and closes the overlay.
- `Esc` closes the overlay without writing.

## Data model and persistence

### Shared state (`shared("space.icons")`)

Custom icons live in Herdr's persisted shared store (`~/.config/herdr-app/shared.json`) under the key `"space.icons"`, matching stock Herdr's `"space.colors"` store:

- Format: a plain JSON object mapping `space.id` to a curated icon ID, for example `{ "s1": "rocket", "box-1.invalid/s2": "database" }`.
- Every icon ID must match the static allowlist of 200 curated kebab-case IDs (`/^[a-z0-9-]+$/`).
- If an entry is missing, unknown, or malformed (including a non-object stored value), callers fall back to `assignSpaceIdentities`'s geometric shape (`triangle`, `diamond`, `pentagon`, `hexagon`, `heptagon`, `octagon`, or `star`).
- Choosing **Auto shape** deletes `map[space.id]` and writes the updated map via `setShared("space.icons", next)`.
- Calling `setShared` re-renders every subscribed Herdr mod in the same frame, so `spider-spaces`, `spider-agents`, and `spider-picker` update immediately without extra IPC.

### Pruning closed spaces safely

Local and remote spaces share one map, and remote space IDs carry a `<machine>/` prefix. Pruning runs only inside `spider-space-icons` when the user saves a choice, never on render frames, so startup and transient disconnects never wipe entries:

- Build `liveIds = new Set(spaces().map(s => s.id))`.
- Build `readyMachines = new Set(machines().filter(m => m.layout === "ready").map(m => m.name))`.
- Keep `[id, icon]` if `icon` is in the 200-icon allowlist and either `liveIds.has(id)` or `id` belongs to a remote machine (`id.includes("/")`) whose prefix is not in `readyMachines`.
- Drop an entry only when its machine is local or `"ready"` and `id` is no longer in `spaces()`.

## Shared icon resolution and rendering

### Single SVG store

All 200 curated Lucide SVGs live in one managed mod directory so setup does not stage duplicate copies across mods:

- `mods/spider-space-icons/icons/<id>.svg` (200 normalized Lucide 1.81.0 SVGs)
- `mods/spider-space-icons/LICENSE-LUCIDE.txt` (exact ISC and Feather MIT license text)
- `mods/spider-space-icons/catalog.js` (ordered 200-entry array of `{ id, tags }`, plus `SPACE_ICON_IDS` Set)
- `mods/spider-space-icons/model.js` (pure filter, ranking, grid navigation, and pruning functions)
- `mods/spider-space-icons/main.js` (popup view)
- `mods/spider-space-icons/mod.json` (`place: "none"`, `title: "Space icon"`, `overlay: { kind: "popup", width: 344, height: 396, frame: "none" }`)

Herdr resolves `svg("mods/<mod>/...")` paths relative to `appHome` from any mod, as `spider-spaces` already does for `mods/spider-agents/space-*.svg` and `spider-picker` does for `mods/spider-tabs/spider.svg`.

### Shared resolver in `packages/herdr/assets/shared/look.js`

`packages/herdr/assets/shared/look.js` (typed in `look.d.ts`, staged into `spider-spaces`, `spider-agents`, `spider-picker`, and `spider-space-icons`) exports `SPACE_ICON_IDS` and `spaceIconPath`:

```js
export function spaceIconPath(spaceId, identities, customIcons, { fallbackMod = 'spider-agents' } = {}) {
  const custom = customIcons && typeof customIcons === 'object' && !Array.isArray(customIcons) ? customIcons[spaceId] : null;
  if (typeof custom === 'string' && SPACE_ICON_IDS.has(custom)) return `mods/spider-space-icons/icons/${custom}.svg`;
  const shape = identities.get(spaceId)?.shape ?? 'triangle';
  return `mods/${fallbackMod}/space-${shape}.svg`;
}
```

Because `SPACE_ICON_IDS` is a fixed allowlist of 200 kebab-case names without slashes or dots, a modified `shared.json` value cannot point outside `mods/spider-space-icons/icons/`.

### Consumer updates

1. **`spider-spaces` (`packages/herdr/assets/look/spaces-a-sidebar/spaces-{0.1.13,0.1.16,0.1.18}.json`).** `row()`, `compact()`, and `remoteSpace()` read `shared("space.icons")` and call `spaceIconPath(w.id, identities, customIcons)`. In expanded `row()` and `remoteSpace()`, the 44 px leading slot (`id: space-icon-${w.id}`) gets `cursor_pointer()`, `hover(s => s.bg(t.hover))`, `tooltip("Change icon")`, stops propagation on `on_mouse_down("left")` so the row does not start a drag or select, and opens `spider-space-icons` on `on_click` with `props: { spaceId: w.id, spaceName: w.name, fallbackShape: shape }`. Collapsed `compact()` and collapsed `remoteSpace()` keep calling `run("space.select", { id: w.id })`.
2. **`spider-agents` (`packages/herdr/assets/look/patches.json` and `spaces-a-sidebar/agents-{0.1.13,0.1.16,0.1.18}.json`).** `spaceIcon(id, name)` reads `shared("space.icons")` and uses `spaceIconPath(id, spaceIdentities, shared("space.icons"))`. Space group headings resolve the space ID from `g.members[0]?.space ?? g.parked?.[0]?.space` so parked-only space groups also show custom icons. Priority-view inline space badges use the same `spaceIcon` helper.
3. **`spider-picker` (`packages/herdr/assets/picker/main.js`).** Space rows call `spaceIconPath(row.space, this.spaceIdentities, herdr.shared?.("space.icons"), { fallbackMod: 'spider-picker' })`.
4. **`spider-menu` (`packages/herdr/assets/look/spaces-a-goto/menu-{0.1.13,0.1.16,0.1.18}.json`).** Adds `["Change icon", "space-icon", { spaceId: tg.id, spaceName: spaces().find(s => s.id === tg.id)?.name ?? "" }]` under `case "space":` directly after **Rename**. `choose()` opens `spider-space-icons` for `"space-icon"`. While updating these menu recipes, also set `.rounded(0)` on `spider-menu` rows in Spider's recipes (leaving Herdr's verified stock built-ins untouched).

## Curated Lucide 1.81.0 catalog and licensing

- Source: `lucide-static@1.81.0` (published 2026-11-26). A reproducible generator script (`scripts/vendor-space-icons.mjs`) reads a pinned tarball or extracted package directory and writes the normalized SVGs, `catalog.js`, `LICENSE-LUCIDE.txt`, and the synced `SPACE_ICON_IDS` list. Lucide is not added to runtime `dependencies`.
- Curated list: exactly 200 outline icons covering engineering workspaces, git, terminals, servers, cloud, databases, containers, agents, research, docs, networking, hardware, tools, nature, travel, media, and markers.
- SVG normalization: strip HTML license comments and `class="lucide ..."` attributes; preserve `xmlns`, `width="24"`, `height="24"`, `viewBox="0 0 24 24"`, `fill="none"`, `stroke="currentColor"`, `stroke-width="2"`, `stroke-linecap="round"`, `stroke-linejoin="round"`, and geometry elements so GPUI's SVG renderer tints them with `.text_color(...)`.
- Attribution and packaging:
  - Ship `packages/herdr/assets/space-icons/LICENSE-LUCIDE.txt` with the full ISC and Feather MIT text from `lucide-static@1.81.0`.
  - Document Lucide Icons in root `NOTICE.md`.
  - Update root `package.json`: include `ISC` in `"license"` and add `"packages/herdr/assets/space-icons"` to `"files"`.

## Setup, staging, doctor, and packaging

- **Staging (`packages/host/src/herdr/ports.ts` and `packages/herdr/src/setup/pane-assets.ts`).** Stage `mods/spider-space-icons/` (all files in `packages/herdr/assets/space-icons`, plus `shared/look.js` and `shared/italic.js`) alongside `spider-picker` and `spider-rail`.
- **Setup and doctor tracking.** Add `'space-icons'` to `modNames(...)` and `'spider-space-icons'` to `managedRoots` and the doctor `'mods'` comparison list so `setup --dry-run`, `setup`, `rollback`, and `doctor` verify every staged icon and script. Because `spider-space-icons` runs no subprocesses and needs no `config.json`, it has no `0600` secret file checks and works across Herdr `0.1.13`, `0.1.16`, and `0.1.18`.
- **Herdr app binary.** No Herdr binary changes are required. Existing `shared()`, `setShared()`, `openOverlay()`, `closeOverlay()`, `InputState`, `Input`, `TextView`, and `svg()` APIs handle the full feature.

## Testing strategy

All new tests follow `TEST-LESSONS.md` (T1 to T12), fail red before implementation, and pass three individual runs under `ctl-run.sh`:

1. **Catalog and asset integrity (`space-icons-catalog.test.ts`).** Verifies 200 unique kebab-case IDs, every ID has a matching normalized `.svg` file with `stroke="currentColor"` and no `<script>` or external URLs, `LICENSE-LUCIDE.txt` is present, and `SPACE_ICON_IDS` in `shared/look.js` equals `catalog.js` exactly.
2. **Model and pruning (`space-icons-model.test.ts`).** Covers ID prefix ranking over tag matches, case-insensitive search, empty query returning all 200 icons, invalid or malformed `shared("space.icons")` fallbacks, 8-column arrow clamping on partial last rows, and `pruneSpaceIcons` keeping offline remote machines while removing deleted spaces on local and `"ready"` remote machines.
3. **Overlay view (`space-icons-view.test.ts`).** Verifies sharp corners (`rounded(0)` on every node), 8-column grid layout, search filtering, footer preview updates on hover and keyboard moves, click and Enter writing `setShared("space.icons", ...)` and closing, **Auto shape** clearing the override and closing, `Esc` closing without writes, and `checking()` doing no side effects.
4. **Consumer and recipe integration.**
   - `spaces-a-sidebar.test.ts`: expanded icon-slot click on local and remote rows stops propagation and opens `spider-space-icons` without selecting or dragging; collapsed click still selects; custom icons render `mods/spider-space-icons/icons/<id>.svg` and invalid IDs fall back.
   - `spaces-a-agents-view.test.ts`: space headings (including parked-only groups) and priority badges render custom icons from `shared("space.icons")` and fall back on invalid values.
   - `spaces-a-picker-view.test.ts`: Go to space rows render custom icons from `shared("space.icons")`.
   - `spaces-a-goto` / menu tests: **Change icon** appears in the space context menu and opens `spider-space-icons`.
   - `look-patches.test.ts` and `cross-machine-patches.test.ts`: recomposed Spaces A and B recipes pass `--check` and digest checks.
   - Setup, doctor, and packaging tests: `spider-space-icons` stages, verifies cleanly in doctor, rolls back, and is included in `pnpm pack`.

## Out of scope

- Custom icon colors (monochrome outline icons only).
- Importing user-supplied SVG files from disk.
- Cross-machine syncing of `shared("space.icons")` (it lives in the Mac Herdr app's `shared.json` and stores both local and remote space IDs).
