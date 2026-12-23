import { TextView as SpiderItalicTextView } from "gpui-base";
import { italicName } from "./shared/italic.js";
// Workspace spaces: stable colored avatars, worktrees under their checkout,
// grouped by machine when more than one is known. After a space's name, the repo
// its first terminal is in now, only where unusual: branch, ahead/behind. Agent state lives in the agents list, not here. Click to
// switch, right-click for its menu, drag to reorder.

/* spider-look:rail-logo-import *//* spider-look:a-spaces-imports */import { View, div, image, svg } from "gpui-kit";
/* spider-look:rail-scrollbar-import */import { v_flex, h_flex, ScrollHandle, Scrollbar } from "gpui-base";
/* spider-look:props-import */import { props, spaces, panes, run, openOverlay, exec, theme, shared, setShared, watchFolder, window, layout } from "herdr";
import { assignSpaceIdentities, spaceIconPath } from "./shared/look.js";
import * as herdr from "herdr";
import { localSpaces, localSpaceRows } from "./local.js";

/* spider-look:sidebar-space-imports */import { settings } from "herdr";
import { SPACE_SLOT, SPACE_ROW, SPACES_TOP, SPACES_BOTTOM, syncSidebar } from "./sidebar.js";
import { localSpaceCreateArgs } from "./local.js";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// Where a space is now: its first terminal's live folder, else where it was made.
// `ps`: panes(), read once by the caller (each read copies every pane).
function place(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}
/* spider-look:sidebar-space-height */const rowHeight = () => SPACE_ROW;
const RAIL_CELL = 32;
// A space's name and its git tail never shrink below this, so a short one ("api")
// stays readable instead of turning into an ellipsis next to a long branch.
const SIDE_MIN = 48;
const railCell = (el) => h_flex().flex_none().justify_center().child(el);
const where = (s, ps) => JSON.stringify([s.machine ?? null, place(s, ps)]);
const base = (path) => path.replace(/\/+$/, "").split("/").pop();
// A repo's name from its git folder: the folder holding .git, a bare repo's own
// name, or the folder holding a hidden bare repo (<project>/.bare).
const repoName = (common) => {
  if (common.endsWith("/.git")) return base(common.slice(0, -5));
  const own = base(common);
  return own === ".bare" ? base(common.slice(0, -own.length - 1)) : own.replace(/\.git$/, "");
};
// Changes made outside Herdr (an editor's save, a commit in another app): looked
// for this often, in repos the list shows, while the window is in front.
const FALLBACK = 60000;
// Places looked at together (two git runs each). All at once, a few hundred spaces
// run out of the app's open files (256 when started from the Dock on macOS) or
// past a machine core's 16 running execs, and those spaces wait for FALLBACK.
const AT_ONCE = 6;

// Both runs, finished: a place isn't done while one of its runs still holds a slot.
async function both(a, b) {
  const done = await Promise.allSettled([a, b]);
  const failed = done.find((d) => d.status === "rejected");
  if (failed) throw failed.reason;
  return done.map((d) => d.value);
}

/* spider-look:a-spaces-obsolete-colours */


// Keep the whole leading emoji in the avatar (same rule in spaces and picker).
// Newer pictographs such as 🖥 may be drawn as emoji without VS16. A trailing
// selector, modifier or joiner can signal that we matched only part of a glyph.
const EMOJI = /^(?:[#*0-9]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|(?=[\u{1F000}-\u{1FFFF}])\p{Extended_Pictographic}|\p{Extended_Pictographic}(?=\uFE0F)|\p{Emoji_Modifier_Base}(?=\p{Emoji_Modifier}))\uFE0F?[\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)(?![\p{Grapheme_Extend}\p{Emoji_Modifier}\u200D])/u;
function spaceAvatar(name) {
  return EMOJI.exec(name)?.[0] ?? ([...name][0]?.toUpperCase() ?? "?");
}

// A space speaks up only when something in it needs you.
export function glyph(status) {
  return status === "blocked" || status === "done" ? "●" : "·";
}

export function tone(t, status) {
  return t[status] ?? t.unknown;
}

export default class Spaces extends View {
  /* spider-look:a-spaces-init */init(_props, cx) {
    this.git = {};
    this.checked = {};
    this.unsure = new Set();
    this.pending = new Set();
    this.busy = {};
    this.at = {};
    this.watching = new Map();
    this.shown = new Set(localSpaces(spaces()).map(space => space.id));
    this.pressed = null;
    this.over = null;
    this.scroll = ScrollHandle.new();
    this.activeAt = -1;
    if (!herdr.checking?.()) cx.timer.every(250, cx => {
      const current = localSpaces(spaces());
      const ids = new Set(current.map(space => space.id));
      const changed = ids.size !== this.shown.size || [...ids].some(id => !this.shown.has(id));
      this.shown = ids;
      const due = this.due(Date.now(), current, panes());
      if (due.size) this.refreshGit(due, cx);
      if (changed) cx.notify();
    });
  }

  /* spider-look:a-spaces-due */
  // Places whose git refs may have changed.
  due(now, sp, ps) {
    const at = {};
    for (const space of localSpaces(sp)) at[space.id] = where(space, ps);
    const keys = new Set(Object.values(at).filter(key => JSON.parse(key)[1]));
    for (const key of Object.keys(this.git)) if (!keys.has(key)) {
      delete this.git[key];
      delete this.checked[key];
      this.unsure.delete(key);
    }
    const repos = new Set(Object.values(this.git).filter(Boolean).map(g => g.repo));
    for (const [repo, pending] of this.watching) if (!repos.has(JSON.stringify([null, repo]))) {
      this.watching.delete(repo);
      pending.cancel?.();
    }
    const due = new Set([...keys].filter(key => !(key in this.git)));
    for (const [id, key] of Object.entries(at)) if (this.at[id] && this.at[id] !== key && keys.has(key)) due.add(key);
    this.at = at;
    const spaceOf = {};
    for (const space of localSpaces(sp)) for (const tab of space.tabs ?? []) spaceOf[tab.id] = space;
    const busy = {};
    for (const pane of ps) {
      if (!pane.terminal || !spaceOf[pane.tab]) continue;
      busy[pane.pane] = pane.status === "working" || !(pane.program?.shell || pane.program?.agent);
      if (this.busy[pane.pane] && !busy[pane.pane]) this.sameRepo(at[spaceOf[pane.tab].id], keys).forEach(key => due.add(key));
    }
    this.busy = busy;
    if (window().active) for (const key of keys) {
      if ((this.git[key] || this.unsure.has(key)) && now - (this.checked[key] ?? 0) > FALLBACK) due.add(key);
    }
    return due;
  }

  // `key` and the other places in its repo (a commit there moves their ahead/behind).
  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  /* spider-look:a-spaces-reconnect */
  // One look at a time, each place once however often it was asked for meanwhile.
  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(AT_ONCE, keys.length) }, async () => {
          while (next < keys.length) await this.check(keys[next++], cx);
        }));
      }
      this.refreshing = false;
      cx.notify();
    });
  }

  // One place's git: branch, ahead/behind, its repo.
  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      // Ref-only reads avoid scanning the worktree or waking its index watch.
      // Two reads: a folder name may itself contain a newline.
      const [r, common] = await both(
        exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd, on }),
        exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on }),
      );
      if (r.code !== 0 || common.code !== 0) {
        // Only git's own "no" is remembered as no repo; anything else is asked again.
        if (!/not a git repository/i.test(r.code !== 0 ? r.stderr : common.stderr)) {
          this.unsure.add(key);
          this.git[key] ??= null;
        } else this.git[key] = null;
        return;
      }
      // The repo's own .git folder names it; a worktree's top differs from it.
      const top = r.stdout.replace(/\n$/, ""), repo = common.stdout.replace(/\n$/, "");
      const [branch, counts] = await both(
        exec("git", ["symbolic-ref", "-q", "HEAD"], { cwd, on }),
        exec("git", ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], { cwd, on }),
      );
      const name = repoName(repo);
      const [ahead, behind] = counts.code === 0 ? counts.stdout.trim().split(/\s+/).map(Number) : [0, 0];
      const info = { name, branch: branch.code === 0 ? branch.stdout.trim().replace(/^refs\/heads\//, "") : "(detached)", ahead, behind, repo: JSON.stringify([on, repo]), linked: repo !== `${top}/.git` };
      this.git[key] = info;
      if (!on) this.watch(repo, cx);
    } catch {
      // Couldn't ask (the machine is away): keep what it showed, look again later.
      this.git[key] ??= null;
      this.unsure.add(key);
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    const pending = watchFolder(repo);
    this.watching.set(repo, pending);
    cx.spawn(async (cx) => {
      let current = pending;
      try {
        for (;;) {
          await current;
          if (this.watching.get(repo) !== current) return;
          const mine = JSON.stringify([null, repo]);
          const keys = Object.keys(this.git).filter((k) => this.git[k]?.repo === mine);
          if (!keys.length) break;
          this.refreshGit(keys, cx);
          current = watchFolder(repo);
          this.watching.set(repo, current);
        }
      } catch {}
      if (this.watching.get(repo) === current) this.watching.delete(repo);
    });
  }

  menu(w) {
    // A popup is as tall as its items; height is only the most.
    /* spider-look:a-spaces-menu-fonts */openOverlay({ mod: "spider-menu", kind: "popup", width: 200, height: 260, props: { tab: "space", target: { id: w.id }, fonts: props()?.fonts } });
  }

  /* spider-look:a-spaces-obsolete-order */

/* spider-look:rail-include-pending */  /* spider-look:a-spaces-order */ordered(includePending = false) {
    const ps = panes();
    return localSpaceRows(spaces()).map(({ space: w, index, tree }) => ({ w, i: index - 1, g: this.git[where(w, ps)] ?? null, tree }));
  }

  /* spider-look:a-spaces-flat */
  // Local space rows in stored order, then other machines' spaces; each row names its machine in a pill.
  grouped(t, collapsed) {
    const rows = this.ordered();
    if (this.scroll) this.activeAt = rows.findIndex(row => row.w.active);
    const list = rows.map(row => collapsed ? this.compact(row, t) : this.row(row, t));
    const remote = spaces().filter(space => typeof space.machine === "string" && space.machine !== "");
    for (const machine of [...new Set(remote.map(space => space.machine))].sort()) {
      for (const w of remote.filter(space => space.machine === machine)) {
        if (this.scroll && w.active) this.activeAt = list.length;
        list.push(this.remoteSpace(w, t, collapsed));
      }
    }
    return list;
  }

  // The machine a space is on, styled like the pane header's machine pill.
  machinePill(machine, t) {
    return div().id(`space-machine-${machine}`).flex_none().max_w(120).truncate().px(8).h(18).flex().items_center().rounded(0).bg("#ffffff14")
      .font_family(props()?.fonts?.paths ?? "CaskaydiaCove Nerd Font").text_size(11).text_color(t.muted ?? t.dim ?? t.foreground).child(machine);
  }

  spaceIconSlot(w, t, active, shape, iconPath, expanded = true) {
    return h_flex().w(SPACE_SLOT).flex_none().items_center().justify_center()
      .when(expanded, el => el.id(`space-icon-${w.id}`).h(SPACE_ROW).cursor_pointer().hover(s => s.bg(t.hover)).tooltip("Change icon")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          cx.stop_propagation();
          openOverlay({ mod: "spider-space-icons", kind: "popup", width: 344, height: 396, frame: "none", props: { spaceId: w.id, spaceName: w.name, fallbackShape: shape, fonts: props()?.fonts } });
        }))
      .child(svg(iconPath).size(14).flex_none().text_color(active ? t.foreground : t.muted));
  }

  // Another machine's rows have no drag or git lookup, but open the space menu on right-click.
  remoteSpace(w, t, collapsed) {
    const identities = assignSpaceIdentities(spaces());
    const shape = identities.get(w.id)?.shape ?? "triangle";
    const iconPath = spaceIconPath(w.id, identities, shared("space.icons"));
    const remoteName = w.name;
    return h_flex().id(`space-${w.id}`).h(SPACE_ROW).flex_none().items_center().cursor_pointer()
      .when(collapsed, el => el.w(SPACE_SLOT).justify_center())
      .when(!collapsed, el => el.gap(9).pr(8))
      .when(w.active, el => el.bg(t.selected))
      .when(!w.active, el => el.hover(s => s.bg(t.hover)))
      .tooltip(`${w.name} on ${w.machine}`)
      .on_click(() => run("space.select", { id: w.id }))
      .on_mouse_down("right", () => this.menu(w))
      .child(this.spaceIconSlot(w, t, w.active, shape, iconPath, !collapsed))
      .when(!collapsed, el => el.child(div().flex_1().min_w(0).truncate().font_family(props()?.fonts?.paths ?? "CaskaydiaCove Nerd Font").text_color(t.foreground).child(italicName(SpiderItalicTextView, `space-${w.id}`, remoteName, t.foreground)))
        .child(this.machinePill(w.machine, t)));
  }


  // Only what's unusual, after the name: "herdr \u00b7 spike \u21912 \u21931". The repo or
  // branch goes when the name already says it (a worktree is named after its branch),
  // and master/main go: nearly every space is on one. When the row is full, it
  // and the name both start from their text's width and give way in proportion.
  gitTail(g, tree, name, t) {
    const raw = g.branch ?? "detached";
    const fullName = name.toLowerCase();
    const emoji = EMOJI.exec(name)?.[0];
    const label = emoji ? name.slice(emoji.length).trim().toLowerCase() : fullName;
    const same = (a) => {
      const text = a.toLowerCase();
      return text === fullName || text === label;
    };
    const branch = same(raw) || raw === "master" || raw === "main" ? "" : raw;
/* spider-look:a-spaces-branch-only */    const where = branch;
    return h_flex()
      .flex_auto()
      .min_w(where ? SIDE_MIN : 0)
      .gap(5)
      .justify_end()
      .items_center()
      .text_size(11.5)
      .text_color(t.dim)
      .when(Boolean(where), (el) => el.child(div().min_w(0).truncate().child(where)))
/* spider-look:a-spaces-git-tones */      .when(g.ahead > 0, (el) => el.child(div().flex_none().text_color(t.dim).child(`\u2191${g.ahead}`)))
      .when(g.behind > 0, (el) => el.child(div().flex_none().text_color(t.dim).child(`\u2193${g.behind}`)));
  }

  row({ w, i, g, tree }, t) {
    const on = w.active;
    const fromIndex = this.pressed === null ? -1 : spaces().findIndex(s => s.id === this.pressed);
    /* spider-look:a-spaces-row-identity */const identities = assignSpaceIdentities(spaces());
    const shape = identities.get(w.id)?.shape ?? "triangle";
    const iconPath = spaceIconPath(w.id, identities, shared("space.icons"));
    return v_flex()
      .relative()
      .id(`space-${w.id}`)
/* spider-look:sidebar-space-leading-slot */      .pr(8)
      .h(rowHeight({ tree }))
      .flex_none()
/* spider-look:sidebar-space-square */      .justify_center()
      .when(on, (el) => el.bg(t.selected))
      .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
      .when(this.pressed === w.id && this.over !== w.id, (el) => el.opacity(0.5))
      .when(this.pressed !== null && this.over === w.id && this.pressed !== w.id, (el) => el.child(
        div().absolute().left(0).right(0).h(2).bg(t.accent)
          .when(fromIndex < i, line => line.bottom(0))
          .when(fromIndex > i, line => line.top(0)),
      ))
      .on_mouse_down("left", () => {
        this.pressed = w.id;
        this.over = w.id;
      })
      .on_mouse_move((_e, cx) => {
        const source = spaces().find(s => s.id === this.pressed);
        const over = source && (source.machine ?? null) === (w.machine ?? null) ? w.id : null;
        if (this.pressed !== null && this.over !== over) {
          this.over = over;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        const from = this.pressed;
        const over = this.over;
        this.pressed = null;
        this.over = null;
        if (from !== null && over === w.id && from !== w.id) {
/* spider-look:a-spaces-drag */          const current = localSpaces(spaces());
          const target = current.find(space => space.id === w.id);
          if (target && current.some(space => space.id === from)) run("space.move", { id: from, index: target.index });
        } else if (from === w.id) run("space.select", { id: w.id });
        cx.notify();
      })
      .on_mouse_down("right", () => this.menu(w))
      .child(
        h_flex()
          .gap(9)
          .items_center()
          /* spider-look:a-spaces-avatar */.child(this.spaceIconSlot(w, t, on, shape, iconPath))
          /* spider-look:mono-space-name */.child(div().flex_initial().min_w(SIDE_MIN).font_family(props()?.fonts?.paths ?? "CaskaydiaCove Nerd Font").truncate().text_color(t.foreground).child(italicName(SpiderItalicTextView, `space-${w.id}`, w.name, t.foreground)))
          /* spider-look:a-spaces-local-machine-pill */.child(g ? this.gitTail(g, tree, w.name, t) : div().flex_1())
          .when(Boolean(props()?.localMachineName), el => el.child(this.machinePill(props().localMachineName, t))),
      );
  }

  /* spider-look:a-spaces-compact */compact({ w }, t) {
    const iconPath = spaceIconPath(w.id, assignSpaceIdentities(spaces()), shared("space.icons"));
    return h_flex()
      .id(`space-${w.id}`)
      .relative()
      .w(SPACE_SLOT)
      .h(SPACE_ROW)
      .flex_none()
      .justify_center()
      .items_center()
      .when(w.active, el => el.bg(t.selected))
      .when(!w.active, el => el.hover(s => s.bg(t.hover)))
      .tooltip(w.name)
      .on_click(() => run("space.select", { id: w.id }))
      .child(svg(iconPath).size(14).flex_none().text_color(w.active ? t.foreground : t.muted));
  }

  /* spider-look:a-spaces-render */render() {
    const t = theme();
    const sidebar = find(layout(), "sidebar");
    const collapsed = (sidebar?.size?.px ?? Infinity) < 160;
    const list = this.grouped(t, collapsed);
    // New space asks which machine when another one is connected; with none, it makes the space here as before.
    const create = () => {
      // The module reaches Herdr's machine list through its namespace import; the patched menu is spider-menu.
      const others = herdr.machines().filter(m => typeof m.name === "string" && m.name);
      if (!others.some(m => m.layout === "ready")) return run("space.new", localSpaceCreateArgs());
      const here = props().localMachineName;
      const rows = [{ name: null, label: here ?? "This computer", note: here ? "This computer" : null, ready: true },
        ...others.filter(m => m.layout === "ready").map(m => ({ name: m.name, label: m.name, note: null, ready: true })),
        ...others.filter(m => m.layout !== "ready").map(m => ({ name: m.name, label: m.name, note: m.layout === "loading" ? "Loading" : "Unreachable", ready: false }))];
      openOverlay({ mod: "spider-menu", kind: "popup", width: 220, height: 10 + 31 * rows.length, props: { tab: "new-space", machines: rows } });
    };
    list.push(h_flex().id("space-new").h(SPACE_ROW).flex_none().items_center().cursor_pointer()
      .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
      .tooltip("New space").accessibility_label("New space").tab_index(0).on_click(create)
      .on_key_down((event, cx) => {
        const key = event?.keystroke?.key ?? event?.key;
        if (key === "enter" || key === "space") { cx.stop_propagation(); create(); }
      })
      .child(h_flex().w(SPACE_SLOT).flex_none().items_center().justify_center().child(svg("mods/spider-chrome/plus.svg").size(14)))
      .when(!collapsed, el => el.child("New space")));
    if (window()) this.spiderSpacesHeight = syncSidebar(sidebar, {
      collapsed, rows: list.length, viewport: (globalThis.window?.viewport_size?.()?.height ?? 0) / (settings().zoom || 1),
      lastPx: this.spiderSpacesHeight, run, storage: localStorage,
    });
    // Bring a new active row into view without changing position on collapse.
    const active = localSpaces(spaces()).find(space => space.active)?.id;
    if (active !== this.revealed || this.activeAt !== this.revealedAt) {
      this.revealed = active;
      this.revealedAt = this.activeAt;
      if (this.activeAt >= 0) this.scroll.scroll_to_item(this.activeAt);
    }
    return v_flex().size_full().min_h(0).bg(t.chrome).text_size(13)
      .border_b(1).border_color("#58585b").pt(SPACES_TOP).pb(SPACES_BOTTOM)
      .child(v_flex().relative().flex_1().min_h(0).w_full()
        .child(v_flex().id("spaces-list").size_full().min_h(0).overflow_y_scroll()
          .track_scroll(this.scroll)
          .on_size_change((_size, cx) => { if (this.activeAt >= 0) { this.scroll.scroll_to_item(this.activeAt); cx.notify(); } })
          .on_mouse_up("left", (_e, cx) => { this.pressed = null; cx.notify(); })
          .children(list))
        .child(Scrollbar.vertical("spaces-list").absolute().inset_0().mode("scrolling")));
  }
}
