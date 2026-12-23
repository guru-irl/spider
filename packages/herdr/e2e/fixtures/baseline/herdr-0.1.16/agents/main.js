// Agents in grouped or priority views; parents take their most urgent sub-agent's place.

/* spider-look:children-imports */import { projectAgentChildren, filterTopLevelAgents, selectAgentChildren, agentRenderInputs, agentChildRows } from "./spider-children.js";
import { View, div, image, svg } from "gpui-kit";
import { FEED_REFRESH_MS, createFeedReader, panelIpcArgv, parseSessionIpcReply } from "./shared/feed.js";
import { assignSpaceIdentities, threadKeylines } from "./shared/look.js";
function spiderProps() { return props() ?? {}; }
/* spider-look:move-menu-import */import { initMoveMenu, renderMoveMenu } from "./move-menu.js";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
/* spider-look:feed-host-imports */import { readTextFile, exec, watchFolder, agents, terminals, panes, machines, focused, spaces, run, theme, shared, setShared, setAgentOrder, openOverlay, closeOverlay, props, window, layout } from "herdr";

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

// To the rail (on macOS wide enough for the traffic lights), or back to the width it had.
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  // Mods edited before the rail went by width still read the flag.
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 44 });
}

// Drops what an agent puts before its title: a status glyph or spinner and the separator
// after it ("✦  Working", "⠋ - Thinking"), and Codex's blinking "[ ! ] " / "[ . ] " mark.
// Stops at an opening bracket or quote, so a title that starts with one ("[web] login") keeps it.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    // First agent, else first focused terminal, else first terminal in the tab.
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

function title(tab, l) {
  const prog = l?.program?.name;
  const live = clean(l?.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((l?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== (l?.terminal ?? l?.address) && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  return (tab.name === prog || !tab.named) && telling ? live : tab.name;
}
const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
const kidStatus = (k, listed) => {
  const s = listed.get(k.address) ?? k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};
const SORTS = [
  { id: "priority", label: "Priority", icon: "clock" },
  { id: "grouped", label: "Grouped by space", icon: "layers" },
];
const sortOf = () => SORTS.find((s) => s.id === shared("agents.sort")) ?? SORTS[0];
const SECTION = { 4: "Needs you", 3: "Done", 2: "Working", 1: "Idle" };
const SECTION_STATUS = { 4: "blocked", 3: "done", 2: "working" };

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// The agent's icon from the app's program table: a one-color glyph or a picture.
/* spider-look:pi-agent-icon */function icon(p, size, color) {
  if ((p?.key ?? p?.name)?.toLowerCase() === "pi") return div().size(size).flex_none().flex().items_center().justify_center().child(svg("mods/spider-tabs/spider.svg").size(Math.round(size * 0.8)).text_color(color));
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

export default class Agents extends View {
/* spider-look:move-menu-init */  init(_props, cx) {
    this.spiderFeedTimer = cx.timer;
    if (spiderProps().moveMenu) { initMoveMenu(this, cx); return; }
    if (props()?.sortMenu) return;
/* spider-look:feed-lifecycle */    this.folded = new Set();
    this.spiderFeeds = [];
    this.expandedConsoles = new Set();
    const root = spiderProps().feedRoot;
    if (root) {
      const watchFeeds = cx => {
        if (this.spiderWatching) return;
        this.spiderWatching = true; this.spiderWatchFailed = false;
        cx.spawn(async cx => {
          try {
            let next = watchFolder(root + "/sessions"); this.spiderWatch = next; next.catch(() => {});
            await this.reloadSpiderFeeds(); cx.notify();
            for (;;) {
              await next;
              if (this.spiderClosed) { next.cancel?.(); return; }
              next.cancel?.();
              next = watchFolder(root + "/sessions"); this.spiderWatch = next; next.catch(() => {});
              await this.reloadSpiderFeeds(); cx.notify();
            }
          } catch { this.spiderWatchFailed = true; this.spiderFeedError = "Feed watch unavailable; retrying"; cx.notify(); }
          finally { this.spiderWatching = false; }
        });
      };
      watchFeeds(cx);
      cx.timer.every(FEED_REFRESH_MS, cx => {
        if (this.spiderClosed || this.spiderLoading) return;
        if (this.spiderWatchFailed) watchFeeds(cx);
        else cx.spawn(async cx => { await this.reloadSpiderFeeds(); cx.notify(); });
      });
    }
    // Each agent's last state and when it changed (ms), kept across restarts.
    try { this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}"); } catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};
    try { this.pendingPins = JSON.parse(localStorage.getItem("pins") ?? "[]"); } catch { this.pendingPins = []; }
    if (!Array.isArray(this.pendingPins)) this.pendingPins = [];
    if (!this.pendingPins.length) localStorage.removeItem("pins");
    this.migratingPins = new Set();
    cx.timer.every(30000, (cx) => cx.notify());
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty) return;
    // Gone and old: the list alone is empty right after a start.
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    localStorage.setItem("changed", JSON.stringify(this.changed));
  }

  // Keep offline pins until their terminal returns, and keep each pending until
  // core echoes the label so a failed write doesn't erase the old pin.
  migratePins(all) {
    const listed = new Map(all.filter((t) => t.state === "live").map((t) => [t.address, t]));
    const pending = this.pendingPins.filter((address) => {
      const terminal = listed.get(address);
      if (!terminal) return true;
      if (terminal.labels?.["herdr.pinned"]) return false;
      if (!this.migratingPins.has(address)) {
        this.migratingPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length === this.pendingPins.length) return;
    this.pendingPins = pending;
    if (pending.length) localStorage.setItem("pins", JSON.stringify(pending));
    else localStorage.removeItem("pins");
  }

  since(a) {
    return this.changed[a.address]?.at ?? 0;
  }

  rank(a) {
    return RANK[a.status] ?? 0;
  }

  sortMenu(t) {
    const on = sortOf().id;
    return v_flex()
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child("Sort agents"))
      .children(SORTS.map((s) => h_flex()
        .id(`sort-${s.id}`)
        .h(31)
        .px(8)
        .gap(9)
        .rounded(7)
        .items_center()
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover))
        .on_click(() => {
          setShared("agents.sort", s.id);
          closeOverlay(props().overlay);
        })
        .child(svg(`mods/workspace-chrome/${s.icon}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child(s.label))
        .when(s.id === on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground)))));
  }

/* spider-look:feed-and-actions */  spiderRows(kind, build) {
    try { return build(); }
    catch { (this.spiderRowDiagnostics ??= new Set()).add(kind); return []; }
  }

  projectChildren(all, addr) {
    const cache = this.spiderRenderRows;
    if (cache?.has(addr)) return cache.get(addr);
    const p = spiderProps();
    const snapshot = this.spiderRenderSnapshot;
    const rows = this.spiderRows("projection", () => agentChildRows(
      projectAgentChildren(all, snapshot?.feeds ?? this.spiderFeeds ?? [], addr, p.labelContract, { ...p.retention, machines: snapshot?.machines ?? machines() }),
      kind => (this.spiderRowDiagnostics ??= new Set()).add(kind)));
    cache?.set(addr, rows);
    return rows;
  }

  async reloadSpiderFeeds() {
    if (this.spiderClosed) return;
    if (this.spiderLoading || Date.now() - (this.spiderReloadAt ?? -Infinity) < FEED_REFRESH_MS) return;
    this.spiderLoading = true;
    this.spiderReloadAt = Date.now();
    try {
      const p = spiderProps();
      if (!p.feedRoot || !p.nodePath) { this.spiderFeeds = []; this.spiderFeedError = "Session feeds not configured; run doctor"; return; }
      this.spiderReader ??= createFeedReader(p, { exec, fetch: (url, options) => fetch(url, options), timer: this.spiderFeedTimer });
      const loaded = await this.spiderReader.read();
      if (this.spiderClosed) return;
      this.spiderFeeds = loaded.feeds;
      this.spiderFeedsLoaded = true;
      this.spiderFeedError = loaded.errors[0]?.message ?? null;
    } catch { this.spiderFeedError = "Session feeds unavailable; run doctor"; }
    finally { this.spiderLoading = false; }
  }

  async close() { this.spiderClosed = true; this.spiderWatch?.cancel?.(); await this.spiderReader?.close(); }

  openChild(k) {
    if (!k.action) { this.spiderFeedError = "No live endpoint for this child"; return; }
    if (k.action.kind === "peek") { this.peek(k.action.terminal); return; }
    const p = spiderProps();
    if (!p.nodePath || !p.cliPath) { this.spiderFeedError = "Child view unavailable; run doctor"; return; }
    const argv = panelIpcArgv(p.nodePath, p.cliPath, k.action.descriptor, k.action.request);
    return exec(argv[0], argv.slice(1))
      .then(reply => {
        const result = parseSessionIpcReply(reply.stdout);
        this.spiderFeedError = reply.code !== 0 ? "Child view unavailable; run doctor" : result?.ok === false ? (result.message || "Child view unavailable; run doctor") : result?.ok === true && result.op === k.action.request.op ? null : "Child view unavailable; run doctor";
      }, () => { this.spiderFeedError = "Child view unavailable; run doctor"; });
  }

  peek(addr) {
    run("terminal.peek", { terminal: addr });
  }

  // Live sub-agents of `addr`, depth first, each with the tree lines in front of it.
/* spider-look:combined-tree */  tree(all, addr, lead = []) {
    const contract = spiderProps().labelContract;
    if (!contract) return [];
    const rows = this.projectChildren(all, addr);
    const hidden = new Set();
    const selected = selectAgentChildren(rows, [...(this.expandedConsoles ?? [])]).filter(row => {
      if (hidden.has(row.parentKey) || this.folded.has(row.parentKey)) { hidden.add(row.key); return false; }
      return true;
    });
    const byKey = new Map(rows.map(row => [row.key, row])), live = new Set();
    for (const row of rows) if (!row.retained) {
      for (let current = row; current && !live.has(current.key); current = byKey.get(current.parentKey)) live.add(current.key);
    }
    (this.spiderHiddenFinished ??= new Map()).set(addr, selected.filter(row => !live.has(row.key)).length);
    const visible = this.spiderShowFinished?.has(addr) ? selected : selected.filter(row => live.has(row.key));
    const remaining = new Map(), stems = [];
    if (this.spiderHiddenFinished.get(addr) > 0) remaining.set(null, 1);
    for (const row of visible) remaining.set(row.parentKey, (remaining.get(row.parentKey) ?? 0) + 1);
    return visible.map(row => {
      const siblings = remaining.get(row.parentKey) - 1; remaining.set(row.parentKey, siblings);
      const lines = [...lead, ...stems.slice(0, row.depth), siblings ? "├" : "└"];
      stems[row.depth] = siblings ? "│" : ""; stems.length = row.depth + 1;
      const hasChildren = rows.some(child => child.parentKey === row.key);
      const open = row.kind === "console" ? this.expandedConsoles?.has(row.key) : !this.folded.has(row.key);
      return { t: { ...row.terminal, ...row, spider: row.kind !== "native" }, lines, hasChildren, open };
    });
  }

/* spider-look:finished-toggle-method */  finishedToggle(t, addr, groupLine = null) {
    const count = this.spiderHiddenFinished?.get(addr) ?? 0, open = this.spiderShowFinished?.has(addr) ?? false;
    if (!count) return [];
    const lines = [...(groupLine ? [groupLine === "├" ? "│" : ""] : []), "└"];
    return [h_flex().id(`finished-toggle-${addr}`).h(24).flex_none().relative().pl(19 + lines.length * 26).pr(8).gap(6).items_center().cursor_pointer()
      .text_size(11.5).text_color(t.dim).hover(el => el.bg(t.hover).text_color(t.foreground))
      .tooltip(open ? "Hide finished subagents" : "Show finished subagents")
      .on_click((_event, cx) => { const shown = (this.spiderShowFinished ??= new Set()); open ? shown.delete(addr) : shown.add(addr); cx.notify(); })
      .children(this.keylines(lines, 24, { first: 5 }))
      .child(svg(open ? `mods/${spiderProps().modId ?? "spider-agents"}/chevron-up.svg` : "mods/workspace-chrome/chevron-right.svg").size(10).flex_none())
      .child(open ? "Hide finished" : `${count} finished`)];
  }

  keylines(lines, height = 26, options = {}) {
    return threadKeylines(div, lines, height, options);
  }

  subRow(t, s, shown, compact) {
    const k = s.t;
/* spider-look:child-status */    const st = k.spider ? (k.status === "error" ? "blocked" : k.status) : kidStatus(k, this.listed);
    /* spider-look:child-icon */const own = `mods/${spiderProps().modId ?? "spider-agents"}`;
    const kindIcon = { subagent: `${own}/bot.svg`, remote: "mods/workspace-chrome/server.svg", console: `${own}/list.svg` }[k.kind];
    const pic = kindIcon ? svg(kindIcon).size(14).flex_none().text_color(t.muted) : (icon(k.program, 14, t.muted) ?? svg("mods/workspace-chrome/terminal.svg").size(14).flex_none().text_color(t.muted));
    const on = k.address === shown;
    return h_flex()
      /* spider-look:child-id */.id(`sub-${k.key}`)
      /* spider-look:thread-indent */.relative().pl(40 + s.lines.length * 26)
      .pr(8)
/* spider-look:sidebar-agent-child-square */      .h(26)
      .flex_none()
/* spider-look:move-row-hook */      .gap(0)
      .items_center()
      .text_size(12.5)
      .when(k.status !== "unreachable" && ["subagent", "console", "remote"].includes(k.kind), el => el.on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation(); openOverlay({ mod: "spider-agents", kind: "popup", width: 280, height: 420, props: { ...spiderProps(), modId: "spider-agents", moveMenu: { kind: k.kind, key: k.key, terminal: k.originalAddress ?? k.address, action: k.action, retained: k.retained } } });
      }))
      .when(on, (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover))
      /* spider-look:child-action */.when(k.status !== "unreachable", el => el.on_click((_e, cx) => { if (k.kind === "native" && this.listed.has(k.address)) run("pane.focus", { terminal: k.address }); else cx.spawn(async cx => { await this.openChild(k); cx.notify(); }); }))
      /* spider-look:thread-keylines */.children(this.keylines(s.lines, 26, { first: s.hasChildren ? 20 : 7 }))
      .when(s.hasChildren && s.open, el => el.children(this.keylines(["│"], 26, { x: 24 + s.lines.length * 26, start: 20 })))
/* spider-look:console-fold */      .when(s.hasChildren, el => el.child(div().id(`${k.kind === "console" ? "console" : "child"}-fold-${k.key}`).absolute().left(4 + s.lines.length * 26).size(11).flex_none().flex().items_center().justify_center().cursor_pointer().text_color(t.dim)
        .hover(el => el.text_color(t.foreground))
        .tooltip(s.open ? (k.kind === "console" ? "Hide commands" : "Hide children") : (k.kind === "console" ? "Show commands" : "Show children"))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          const folded = k.kind === "console" ? (this.expandedConsoles ??= new Set()) : this.folded;
          folded.has(k.key) ? folded.delete(k.key) : folded.add(k.key); cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${s.open ? "down" : "right"}.svg`).size(11).flex_none())))
      .when(Boolean(pic), el => el.child(div().id(`thread-icon-${k.key}`).absolute().left(17 + s.lines.length * 26).size(14).flex_none().child(pic)))
      /* spider-look:mono-child-name */.child(div().flex_1().truncate().font_family(spiderProps().fonts?.paths ?? "CaskaydiaCove Nerd Font").text_color(on ? t.foreground : t.muted)/* spider-look:child-details */.child(k.name || k.template || k.program?.name || k.address).tooltip([k.description, k.outcome, k.retained ? "Saved output" : null, k.completeness === "unknown" ? "Output completeness unknown" : null, !k.action ? "No live endpoint" : null, k.originalAddress].filter(Boolean).join(" · ")))
      /* spider-look:child-chip */.child(this.status(t, { status: k.status === "error" ? "error" : st, address: k.address, outcome: /^(exit|signal) /.test(k.outcome ?? "") ? k.outcome : null }, compact));
  }

  // compact: a ! for blocked where a header already says "Needs you".
  status(t, a, compact = false) {
/* spider-look:deferred-chips */    const color = t[a.status] ?? t.dim;
    const deferred = { waiting: "Waiting", queued: "Queued", paused: "Paused", disconnected: "Disconnected", unreachable: "Unreachable", cancelled: "Cancelled", unknown: "Unknown" }[a.status];
    if (deferred) return div().flex_none().px(8).h(18).rounded(999).bg(t.hover).text_size(10.5).text_color(t.muted).flex().items_center().child(deferred);
    if (a.status === "working") return /* spider-look:moon-working */div().size(12).mx(1).flex_none().font_family("CaskaydiaCove Nerd Font").text_size(12).line_height(1).text_color(t.working).frames(["\uE3E3", "\uE3E1", "\uE3DF", "\uE3DD", "\uE3DB", "\uE3D9", "\uE3D7", "\uE3D5", "\uE3D3", "\uE3D1", "\uE3CF", "\uE3CD", "\uE3CB", "\uE3C9"], 1000 / 14);
/* spider-look:style-2 */    const core = a.status === "blocked" ? (this.spiderRenderSnapshot?.terminals ?? terminals()).find((x) => x?.address === a.address) : null;
    const coreState = core && (typeof core.status === "string" ? core.status : core.status?.state);
    if (a.status === "error" || coreState === "error") {
      const red = t.ansi1, label = a.outcome ?? (compact ? null : "Error");
      return h_flex().flex_none().gap(4).items_center().tooltip(a.outcome ?? "Failed")
        .when(Boolean(label), el => el.child(div().font_family(spiderProps().fonts?.paths ?? "CaskaydiaCove Nerd Font").text_size(10.5).text_color(red).child(label)))
        .child(svg("mods/workspace-chrome/x.svg").size(12).mx(1).flex_none().text_color(red));
    }
    if (a.status === "done") return svg("mods/workspace-chrome/check.svg").size(12).mx(1).flex_none().text_color(t.dim);
    if (a.status === "blocked" && compact) /* spider-look:style-4 */return div().size(14).flex_none().rounded(999).bg(t.blocked + "26").text_size(10.5).font_bold().text_color(t.blocked).flex().items_center().justify_center().child("!");
    if (a.status === "blocked") return div()/* spider-look:style-3 */.flex_none().px(8).h(18).rounded(999).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).flex().items_center().child("Needs you");
/* spider-look:moon-idle */    // Idle matches pi's dim new-moon glyph.
    if (a.status === "idle") return div().size(12).mx(1).flex_none().font_family("CaskaydiaCove Nerd Font").text_size(12).line_height(1).text_color(t.dim).child("\uE3E3");
    return div().size(7).mx(3).flex_none().rounded(4).bg(a.status === "done" ? color : t.dim + "00");
  }

/* spider-look:move-menu-render */  render(cx) {
    if (spiderProps().moveMenu) return renderMoveMenu(this, cx);
    const t = theme();
    if (props()?.sortMenu) return this.sortMenu(t);
/* spider-look:standalone-empty-state */    const collapsed = narrow();
    if (collapsed) return v_flex().h(0);
    if (!spiderProps().labelContract) return v_flex().w_full().p(12).gap(4)
      .child(div().text_size(13).text_color(t.foreground).child("Agents unavailable"))
      .child(div().text_size(11.5).text_color(t.muted).child("Open a configured workspace or run doctor."));
    const sort = sortOf();
/* spider-look:filter-replay */    this.spiderRowDiagnostics = new Set();
    const snapshot = agentRenderInputs({
      agents: this.spiderRows("agent", agents), terminals: this.spiderRows("terminal", terminals),
      spaces: this.spiderRows("space", spaces), panes: this.spiderRows("pane", panes),
      machines: this.spiderRows("machine", machines), feeds: this.spiderFeeds ?? [],
    }, kind => this.spiderRowDiagnostics.add(kind));
    let list = filterTopLevelAgents(snapshot.agents, snapshot.terminals, spiderProps().labelContract);
    this.listed = new Map(list.map((a) => [a.address, a.status]));
/* spider-look:render-projection-begin */    const all = snapshot.terminals;
    this.spiderRenderSnapshot = snapshot;
    this.spiderRenderRows = new Map();
    try {

    this.migratePins(all);
    const shown = focused()?.agent;
    const now = Date.now();
    this.track(list, now);
    // A kept sub-agent (one with a pane) is in agents() too: where a tree shows
    // it, it gets no row of its own, unless it's pinned.
    const nested = new Set(collapsed ? [] : list.flatMap((a) => this.tree(all, a.address).map((s) => s.t.address)));
    list = list.filter((a) => a.pinned || !nested.has(a.address));
    const tabCounts = new Map();
    for (const a of list) tabCounts.set(a.tab, (tabCounts.get(a.tab) ?? 0) + 1);
    const byPriority = sort.id === "priority";
    const urgency = new Map(list.map((a) => [a.address, Math.max(this.rank(a), .../* spider-look:live-child-priority */this.projectChildren(all, a.address).filter((child) => !child.retained && !["unreachable", "unknown", "disconnected"].includes(child.status)).map((child) => RANK[kidStatus(child, this.listed)] ?? 0))]));
    const rankOf = (a) => urgency.get(a.address);
    if (byPriority) list = [...list].sort((x, y) => rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || y.seq - x.seq);
    const pinned = list.filter((a) => a.pinned);
    const rest = list.filter((a) => !a.pinned);
    list = [...pinned, ...rest];
    setAgentOrder(list.map((a) => a.address));

/* spider-look:grouped-tree */    const withKids = (a, i, groupLine = null) => {
      const subs = collapsed ? [] : this.spiderRows("projection", () => this.tree(all, a.address, groupLine ? [groupLine === "├" ? "│" : ""] : [])).map(s => ({ ...s, grouped: Boolean(groupLine) }));
      const r = this.spiderRows("agent", () => [row(a, i, subs, groupLine)])[0];
      if (!r) return [];
      if (this.folded.has(a.address)) return [r];
/* spider-look:finished-toggle-row */      return [r, ...subs.flatMap(s => this.spiderRows("child", () => [this.subRow(t, s, shown, byPriority)])), ...this.spiderRows("finished", () => this.finishedToggle(t, a.address, groupLine))];
    };

    // The fold chevron; folded, the count too, colored by the most urgent one.
/* spider-look:fold-count-argument */    const childCounts = addr => {
      const rows = this.projectChildren(all, addr);
      const consoles = rows.filter(child => child.kind === "console" && child.status !== "unreachable" && child.terminal?.state === "live");
      const bots = rows.filter(child => !child.retained && !["unreachable", "unknown", "disconnected"].includes(child.status) && child.kind !== "console" && !(child.kind === "remote" && rows.some(parent => parent.kind === "console" && parent.key === child.parentKey)));
      const states = rows.filter(child => !child.retained && !["unreachable", "unknown", "disconnected"].includes(child.status)).map(child => kidStatus(child, this.listed));
      return { consoles, bots, states };
    };
    const fold = (a, subs, live) => {
      /* spider-look:live-child-fold-color */const sts = childCounts(a.address).states;
      const top = sts.reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
      const open = !this.folded.has(a.address);
      return div()
/* spider-look:fold-pill-style */        .id(`fold-${a.address}`)
        .h(18)
        .px(6)
        .gap(4)
        .flex()
        .flex_none()
        .items_center()
        .rounded(999)
        .bg(t.hover)
        .text_size(11)
        .text_color(open ? t.dim : (t[top] ?? t.dim))
        .cursor_pointer()
        .tooltip(`${live.length} subagent${live.length === 1 ? "" : "s"}`)
        .hover((s) => s.bg(t.selected).text_color(t.foreground))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          open ? this.folded.add(a.address) : this.folded.delete(a.address);
          cx.notify();
        })
/* spider-look:fold-pill-icon */        .child(svg(`mods/${spiderProps().modId ?? "spider-agents"}/bot.svg`).size(11).flex_none())
        .child(String(live.length));
    };

    // A row reads "space \u00b7 detail": the detail is a tab someone named or the
    // agent's own title, never an automatic tab number unless two rows would
    // otherwise read the same.
    // Read the pane snapshot once: every host read copies the whole list into JS.
    const leads = leadPanes(panes());
    const tabs = new Map(/* spider-look:render-tab-snapshot */snapshot.spaces.flatMap(s => s.tabs).map(tab => [tab.id, tab]));
    const labels = new Map(list.map(a => {
      const tab = tabs.get(a.tab);
      const many = tabCounts.get(a.tab) > 1;
      return [a.address, tab ? title(many ? { ...tab, named: false } : tab, many ? a : leads.get(a.tab)) : (a.title || a.program?.name || "")];
    }));
/* spider-look:agent-row-name */    const sessionName = a => snapshot.feeds.find(feed => feed.owner?.terminal?.address === a.address && feed.owner?.name)?.owner.name;
    const label = a => sessionName(a) || labels.get(a.address);
/* spider-look:session-name-detail */    const detail = new Map(list.map(a => [a.address, /^\d+$/.test(label(a)) && !sessionName(a) && !(tabs.some(tab => tab.id === a.tab) && sharedTab(a.tab)) ? null : label(a)]));
    const seen = {};
    for (const a of list) { const k = `${a.space_name}\u0000${detail.get(a.address) ?? ""}`; seen[k] = (seen[k] ?? 0) + 1; }
    for (const a of list) {
      if (detail.get(a.address) == null && seen[`${a.space_name}\u0000`] > 1) detail.set(a.address, label(a));
    }

/* spider-look:agent-name-text */    const spaceIdentities = assignSpaceIdentities(snapshot.spaces);
    const spaceIcon = (id, name) => {
      const identity = spaceIdentities.get(id);
      return svg(`mods/spider-agents/space-${identity.shape}.svg`).size(14).flex_none().text_color(t.muted).tooltip(name);
    };
    const nameText = (name, idle) => div().min_w(0).max_w(200).truncate().font_family(spiderProps().fonts?.paths ?? "CaskaydiaCove Nerd Font").text_color(idle ? t.muted : t.foreground).child(name);
    const row = (a, i, subs = [], groupLine = null) => {
/* spider-look:pi-agent-mark-colour */      const pic = icon(a.program, 14, (a.program?.key ?? a.program?.name)?.toLowerCase() === "pi" ? t.muted : t.foreground) ?? svg("mods/workspace-chrome/terminal.svg").size(14).flex_none().text_color(t.muted);
      const more = detail.get(a.address);
      // An agent on another machine (`vps/t7`) says which.
      const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
      if (collapsed) {
        return h_flex()
          .id(`ag-${a.address}`)
          .h(26)
          .px(8)
          .flex_none()
          .items_center()
          .gap(4)
          .hover((s) => s.bg(t.hover))
/* spider-look:move-session-rail-hook */          .when(Boolean(a.pane), el => el.on_mouse_down("right", (_e, cx) => {
            cx.stop_propagation(); openOverlay({ mod: "spider-agents", kind: "popup", width: 280, height: 420, props: { ...spiderProps(), modId: "spider-agents", moveMenu: { kind: "pane", pane: a.pane, terminal: a.address } } });
          }))
          .on_click(() => run("pane.focus", { pane: a.pane }))
          .child(div().flex_1().min_w(0).whitespace_nowrap().text_right().text_color(t.muted).child(String(i + 1)))
          .child(h_flex().w(14).flex_none().items_center().justify_center().child(this.status(t, a, true)));
      }
      const when = this.since(a);
      const idle = a.status === "idle" && !a.focused;
      const isPinned = a.pinned;
/* spider-look:remove-row-pin */      const hasChildren = subs.length > 0 || (this.spiderHiddenFinished?.get(a.address) ?? 0) > 0;
      const { consoles: liveConsoles, bots: liveBotChildren } = this.folded.has(a.address) ? childCounts(a.address) : { consoles: [], bots: [] };
      // Under a space header the space goes without saying; an automatic tab number says nothing.
      // Without a space header above (priority, pinned) the row names its space.
      const full = byPriority || isPinned;
      const name = full ? a.space_name || label(a) : more ?? (/^\d+$/.test(label(a)) ? a.program?.name || label(a) : label(a));
/* spider-look:fold-row-padding */      return h_flex()
        .id(`ag-${a.address}`)
        .relative().pl(groupLine ? 66 : 40)
        .pr(8)
        .h(30)
        .flex_none()
/* spider-look:sidebar-agent-square */        .items_center()
        .gap(9)
/* spider-look:move-session-row-hook */        .when(a.focused, (el) => el.bg(t.selected))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .when(Boolean(a.pane), el => el.on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation(); openOverlay({ mod: "spider-agents", kind: "popup", width: 280, height: 420, props: { ...spiderProps(), modId: "spider-agents", moveMenu: { kind: "pane", pane: a.pane, terminal: a.address } } });
        }))
/* spider-look:remove-row-hover */
        .on_click(() => run("pane.focus", { pane: a.pane }))
/* spider-look:fold-and-pin-slots */        .when(Boolean(groupLine), el => el.children(this.keylines([groupLine], 30, { first: hasChildren ? 20 : 7 })))
        .when(hasChildren && !this.folded.has(a.address), el => el.children(this.keylines(["│"], 30, { x: groupLine ? 50 : 24, start: 22 })))
        .when(hasChildren, el => el.child(div().id(`fold-slot-${a.address}`).absolute().left(groupLine ? 30 : 4).size(11).flex_none()
          .child(div().id(`fold-left-${a.address}`).size(11).flex_none().flex().items_center().justify_center().text_color(t.dim).cursor_pointer()
            .hover(s => s.text_color(t.foreground)).tooltip(this.folded.has(a.address) ? "Show subagents" : "Hide subagents")
            .on_click((_e, cx) => { cx.stop_propagation(); this.folded.has(a.address) ? this.folded.delete(a.address) : this.folded.add(a.address); cx.notify(); })
            .child(svg(`mods/workspace-chrome/chevron-${this.folded.has(a.address) ? "right" : "down"}.svg`).size(11)))))
        .child(div().id(`agent-pin-${a.address}`).absolute().left(groupLine ? 43 : 17).size(14).flex_none().flex().items_center().justify_center().rounded(4).cursor_pointer()
            .text_color(t.dim).hover(s => s.text_color(t.foreground)).tooltip(isPinned ? "Unpin" : "Pin to the top")
            .on_hover((on, cx) => { if (on) this.iconHovered = a.address; else if (this.iconHovered === a.address) this.iconHovered = null; cx.notify(); })
            .on_click((_e, cx) => { cx.stop_propagation(); run("terminal.pin", { terminal: a.address, pinned: !isPinned }); this.iconHovered = null; cx.notify(); })
            .child(this.iconHovered === a.address ? svg(`mods/workspace-chrome/${isPinned ? "pin-off" : "pin"}.svg`).size(13) : pic))
        .child(h_flex().flex_1().min_w(0).gap(5).items_center()
          /* spider-look:mono-agent-name */.child(full && more ? (spaceIdentities.has(a.space) ? spaceIcon(a.space, a.space_name) : div().min_w(0).max_w(120).truncate().font_family(spiderProps().fonts?.paths ?? "CaskaydiaCove Nerd Font").text_color(idle ? t.muted : t.foreground).child(name)) : nameText(name, idle))
          /* spider-look:priority-name-text */.when(full && Boolean(more), el => el.child(nameText(more, idle))))
        /* spider-look:mono-machine */.when(Boolean(machine), el => el.child(div().text_size(10).font_family(spiderProps().fonts?.paths ?? "CaskaydiaCove Nerd Font").text_color(t.dim).child(machine)))
/* spider-look:folded-count-only */        .when(hasChildren && liveBotChildren.length > 0, el => el.child(fold(a, subs, liveBotChildren)))
        .when(liveConsoles.length > 0, el => el.child(h_flex().id(`console-count-${a.address}`).h(18).px(6).gap(4).flex_none().items_center().rounded(999).bg(t.hover).text_size(11).text_color(t.dim).cursor_pointer().tooltip(`${liveConsoles.length} console${liveConsoles.length === 1 ? "" : "s"}`).hover(s => s.bg(t.selected).text_color(t.foreground)).on_click((_e, cx) => { cx.stop_propagation(); this.folded.delete(a.address); cx.notify(); }).child(svg("mods/workspace-chrome/terminal.svg").size(11).flex_none()).child(String(liveConsoles.length))))
/* spider-look:keep-elapsed-time */        .when(Boolean(when), el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(now - when))))
        .child(this.status(t, a, byPriority && !isPinned));
    };

    // Groups in list order: spaces (grouped) or priority sections. Agents of a
    // space are next to each other in agents(), so neighbours make a group.
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }] : [];
    for (const a of rest) {
      const r = rankOf(a) || RANK.idle;
      const id = byPriority ? `sec-${r}` : `sp-${a.space}`;
      if (groups.at(-1)?.id === id) groups.at(-1).members.push(a);
      else groups.push({ id, label: byPriority ? SECTION[r] : a.space_name || "", status: byPriority ? SECTION_STATUS[r] : null, members: [a] });
    }

    // A group's header; it folds the group. Folded, it says how many and the most urgent state.
    const header = (g) => {
      const open = !this.folded.has(g.id);
      const top = g.members.reduce((m, a) => ((RANK[a.status] ?? 0) > (RANK[m] ?? 0) ? a.status : m), null);
      return h_flex()
        .id(g.id)
        .px(8)
        .pt(8)
        .h(30)
        .flex_none()
        .gap(6)
        .items_center()
        .text_size(11)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => {
          open ? this.folded.add(g.id) : this.folded.delete(g.id);
          cx.notify();
        })
        .child(div().truncate().text_color(t[g.status] ?? t.dim).child(g.label))
        .when(byPriority || !open, (el) => el.child(div().text_color(t.dim).child(String(g.members.length))))
        .child(div().flex_1())
        .when(!open, (el) => el
          .when(!byPriority && top && top !== "idle", (el) => el.child(this.status(t, { status: top }, true)))
          .child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim)));
    };
    const rows = collapsed
      /* spider-look:collapsed-tree */? list.flatMap((a, i) => withKids(a, i))
      /* spider-look:one-list */: byPriority ? list.flatMap((a, i) => withKids(a, i)) : groups.flatMap((g) => [...this.spiderRows("group", () => [header(g)]), ...(this.folded.has(g.id) ? [] : g.members.flatMap((a, i) => withKids(a, i, i === g.members.length - 1 ? "└" : "├")))]);

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      /* spider-look:section-divider */.pt(8)
      .text_size(13)
      .when(!collapsed, (el) =>
        el.child(
          h_flex()
            .px(16)
/* spider-look:sidebar-agents-heading-height */            .h(30)
            .flex_none()
            .items_center()
            .justify_between()
            .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Agents"))
            .child(
              div()
                .id("ag-sort")
                .text_size(11)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(() => openOverlay({ /* spider-look:copy-sort-popup */mod: spiderProps().modId ?? "agents", kind: "popup", width: 200, height: 140, props: { sortMenu: true } }))
                .tooltip(`Sort agents: ${sort.label}`)
                .child(svg(`mods/workspace-chrome/${sort.icon}.svg`).size(14)),
            ),
        ),
      )
      .when(list.length === 0 && !collapsed, (el) =>
        el.child(div().px(12).text_size(12).text_color(t.dim).child("No agent status yet. Agents show up here when they report their status. Older versions and agents inside tmux may not.")),
      )
      /* spider-look:feed-diagnostic */.when(Boolean(this.spiderFeedError) && !collapsed, el => el.child(div().px(12).text_size(11).text_color(t.dim).child(this.spiderFeedError)))
      .when(this.spiderRowDiagnostics.size > 0 && !collapsed, el => el.child(div().px(12).text_size(11).text_color(t.dim)
        .child(`Some agent rows unavailable (${[...this.spiderRowDiagnostics].sort().join(", ")})`)))
      .child(v_flex().relative().flex_1().min_h(0).w_full()
        .when(this.spiderRowDiagnostics.size > 0 && !collapsed, el => el.child(div().px(12).text_size(11).text_color(t.dim)
        .child(`Some agent rows unavailable (${[...this.spiderRowDiagnostics].sort().join(", ")})`)))
      .child(v_flex().id("ag-list").size_full().overflow_y_scroll().children(rows))
        .child(Scrollbar.vertical("ag-list").absolute().inset_0().mode("scrolling")))
/* spider-look:render-projection-end */;
    } finally { this.spiderRenderRows = null; this.spiderRenderSnapshot = null; }
  }
}
