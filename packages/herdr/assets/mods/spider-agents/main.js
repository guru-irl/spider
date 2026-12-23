import { TextView as SpiderItalicTextView } from "gpui-base";
import { italicName } from "./shared/italic.js";
// Agents in grouped or priority views; parents take their most urgent sub-agent's place.

/* spider-look:children-imports *//* spider-look:a-agents-imports */import { indexAgentChildren, projectAgentChildren, filterTopLevelAgents, selectAgentChildren, agentRenderInputs, agentChildRows, agentModelInputKey, agentModelRowKey, agentModelOutputKey, agentModelChildStats, agentModelTreeStates } from "./spider-children.js";
import { View, div, image, svg } from "gpui-kit";
/* spider-look:b-move-imports */import { FEED_REFRESH_MS, createFeedReader, panelIpcArgv, parseSessionIpcReply } from "./shared/feed.js";
import { createMoveDisplays, movePopupBounds, selectMoveRows } from "./shared/move-progress.js";
import { renderMoveRow, renderMoveStatus, withMoveDetail } from "./move-rows.js";
const MOVE_REFRESH_MS = 1000;
const moveFeedDue = view => Date.now() - (view.spiderReloadAt ?? -Infinity) >= (view.spiderMoveDisplays?.hasLive() ? MOVE_REFRESH_MS : FEED_REFRESH_MS);
import { assignSpaceIdentities, spaceIconPath, threadKeylines } from "./shared/look.js";
function spiderProps() { return props() ?? {}; }
/* spider-look:move-menu-import */import { initMoveMenu, renderMoveMenu } from "./move-menu.js";
import { v_flex, h_flex, Scrollbar, TextView } from "gpui-base";
/* spider-look:feed-host-imports */import { readTextFile, exec, watchFolder, agents, terminals, panes, machines, focused, spaces, run, theme, shared, setShared, setAgentOrder, openOverlay, closeOverlay, props, window, layout } from "herdr";
import * as herdr from "herdr";
import { hc, nextCommand } from "herdr";
import { groupAgentsByMachine, machineGroupCounts } from "./grouping.js";
import { createMachineConnections, machineConnection, machineRebuilt } from "./connections.js";
import { projectConsoleGroups, toggleConsoleGroup } from "./console-groups.js";
/* spider-look:b-navigation-imports */import { projectNavigation, orderSpaceAgents, navigationAgents, indexPaneNavigation, sidebarActivitySources, sidebarActivity, sidebarActivityChildren } from "./shared/navigation.js";
import { FEED_DISCONNECT_MS, parseFeed, requestPaneService } from "./shared/feed.js";
import { createAgentExitVisibility, watchAgentExits } from "./quick-exit.js";
import { createPaneServiceState, createSubagentOpenState, disableUnavailableRemoteActions } from "./shared/pane-service-state.js";
import { beginPresentationDrag } from "./move.js";
import { describeOpenFailure } from "./shared/open-failure.js";

/* spider-look:a-notification-import */import { createDecisionToasts, createNotificationSound } from "./sound.js";
import { notify as spiderPostToast, playSound as spiderPlaySound } from "herdr";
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
// Stops at an opening bracket or quote, so a title that starts with one ("[web] login") keeps it,
// and at an emoji ("🔴 login", "❤️ deploy"), except for known status marks.
const clean = (s) => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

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
// A kept sub-agent (one with a pane) is in agents() too: it keeps its own status, done included.
const kidStatus = (k, listed) => {
  if (listed.has(k.address)) return listed.get(k.address);
  const s = k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};
/* spider-look:a-agents-sorts */const SORTS = [
  { id: "priority", label: "Priority", icon: "clock" },
  { id: "grouped", label: "Grouped by space", icon: "layers" },
  { id: "machine", label: "Grouped by machine", icon: "server" },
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
/* spider-look:move-menu-init */  /* spider-look:a-agents-init */init(_props, cx) {
    if (herdr.checking?.()) return;
    this.spiderFeedTimer = cx.timer;
    if (spiderProps().moveMenu) { initMoveMenu(this, cx); return; }
    if (props()?.sortMenu) return;
/* spider-look:feed-lifecycle */    this.folded = new Set();
    this.spiderFeeds = [];
    this.expandedConsoles = new Set();
    let expandedSubagents;
    try { expandedSubagents = JSON.parse(localStorage.getItem("spider.subagents.expanded") ?? "[]"); } catch { expandedSubagents = []; }
    const savedSubagents = Array.isArray(expandedSubagents) ? expandedSubagents.filter(key => typeof key === "string") : [];
    this.expandedSubagents = new Set(savedSubagents.slice(-200));
    if (savedSubagents.length > 200) try { localStorage.setItem("spider.subagents.expanded", JSON.stringify([...this.expandedSubagents])); } catch {}
    const reload = async () => {
      const previous = this.spiderReloadAt;
      await this.reloadSpiderFeeds();
      if (!this.spiderClosed && this.spiderReloadAt !== previous) this.spiderRequestRefresh();
    };
    const root = spiderProps().feedRoot;
    if (root) {
      const watchFeeds = cx => {
        if (this.spiderWatching) return;
        this.spiderWatching = true; this.spiderWatchFailed = false;
        cx.spawn(async cx => {
          try {
            let next = watchFolder(root + "/sessions"); this.spiderWatch = next; next.catch(() => {});
            void reload();
            for (;;) {
              const paths = await next;
              if (this.spiderClosed) { next.cancel?.(); return; }
              next.cancel?.();
              next = watchFolder(root + "/sessions"); this.spiderWatch = next; next.catch(() => {});
              this.spiderWatchAgentExits?.(root, paths);
              void reload();
            }
          } catch { this.spiderWatchFailed = true; this.spiderFeedError = "Feed watch unavailable; retrying"; this.spiderRequestRefresh(); }
          finally { this.spiderWatching = false; }
        });
      };
      /* spider-look:b-navigation-tick */this.spiderMoveDisplays = createMoveDisplays({ shared, setShared, openOverlay, closeOverlay, sessionStorage: globalThis.window.sessionStorage,
        getLeftoverHomes: () => this.spiderModel ? this.spiderModel.snapshot.paneNavigation?.leftoverHomes ?? null : undefined,
        getBounds: () => movePopupBounds(globalThis.window.viewport_size(), layout(), herdr.settings().zoom), platform: () => window()?.platform });
      this.spiderMoveDisplays.tick();
      watchFeeds(cx);
      this.spiderMoveFeedTimer = cx.timer.every(MOVE_REFRESH_MS, cx => {
        if (this.spiderClosed) return;
        this.spiderMoveDisplays.tick();
        void this.spiderRefreshPaneService();
        const reloadStalled = this.spiderLoading && Date.now() - (this.spiderLoadingAt ?? -Infinity) > FEED_DISCONNECT_MS;
        if (window()?.visible === false || (this.spiderLoading ? !reloadStalled : !moveFeedDue(this))) return;
        if (this.spiderWatchFailed) watchFeeds(cx);
        else cx.spawn(async () => { await reload(); });
      });
    }
    // Each agent's last state and when it changed (ms), kept across restarts.
    try { this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}"); } catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};
    try { this.pendingPins = JSON.parse(localStorage.getItem("pins") ?? "[]"); } catch { this.pendingPins = []; }
    if (!Array.isArray(this.pendingPins)) this.pendingPins = [];
    if (!this.pendingPins.length) localStorage.removeItem("pins");
    this.migratingPins = new Set();
    cx.timer.every(30000, cx => {
      if (this.spiderModel && this.spiderDurationKey(Date.now()) !== this.spiderDurationAtRender) cx.notify();
      this.spiderRequestRefresh();
    });
    this.spiderConnections = createMachineConnections({ hc, storage: localStorage, notify: () => {} });
    const refreshMachines = cx => cx.spawn(async () => { await this.spiderConnections.refresh(); if (!this.spiderClosed) this.spiderRequestRefresh(); });
    refreshMachines(cx);
    cx.timer.every(15000, refreshMachines);
    this.spiderOpening = new Set();
    this.expandedConsoleGroups = new Set();
    this.foldedMachines = new Set();
    cx.spawn(async cx => {
      try {
        for (;;) {
          const command = await nextCommand();
          if (this.spiderClosed) break;
          let changed = false;
          const sort = command === "sort-priority" ? "priority" : command === "sort-space" ? "grouped" : command === "sort-machine" ? "machine" : null;
          if (sort) {
            changed = sortOf().id !== sort;
            if (shared("agents.sort") !== sort) setShared("agents.sort", sort);
          } else if (command.startsWith("console-group-toggle:")) {
            let key = null;
            try { key = decodeURIComponent(command.slice("console-group-toggle:".length)); } catch {}
            if (key) changed = this.toggleCurrentConsoleGroup(key) === true;
          }
          else if (command.startsWith("activate-session:")) {
            let id = null;
            try { id = decodeURIComponent(command.slice("activate-session:".length)); } catch {}
            if (id) cx.spawn(async cx => {
              const previous = this.spiderFeedError;
              await this.activateSession(id);
              if (this.spiderFeedError !== previous) cx.notify();
            });
          }
          if (changed) cx.notify();
        }
      } catch { if (!this.spiderClosed) { this.spiderFeedError = "Agent commands unavailable"; cx.notify(); } }
    });
    this.spiderModelEnabled = true;
    this.spiderRequestRefresh();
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

/* spider-look:a-agents-hold-done */  // A viewed Done agent stays in Done when looking at it makes it idle.
  hold(list) {
    const cur = list.find((a) => a.focused);
    const same = cur && cur.address === this.held?.address;
    if (!same || cur.status !== "idle") this.held = cur ? { address: cur.address, rank: RANK[cur.status] ?? 0 } : null;
  }

  rank(a) {
    const sawDone = a.address === this.held?.address && this.held.rank === RANK.done && a.status === "idle";
    return sawDone ? RANK.done : RANK[a.status] ?? 0;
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
        .rounded(0)
        .items_center()
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover))
        .on_click(() => {
          setShared("agents.sort", s.id);
          closeOverlay(props().overlay);
        })
        .child(svg(`mods/spider-chrome/${s.icon}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child(s.label))
        .when(s.id === on, (el) => el.child(svg("mods/spider-chrome/check.svg").size(14).flex_none().text_color(t.foreground)))));
  }

/* spider-look:feed-and-actions */  spiderRows(kind, build) {
    try { return build(); }
    catch { (this.spiderRowDiagnostics ??= new Set()).add(kind); return []; }
  }

/* spider-look:b-navigation-children */  spiderRefreshPaneService(p = spiderProps()) {
    if (this.spiderClosed || !p.nodePath || !p.cliPath) return Promise.resolve();
    const updatePane = () => {
      const state = this.spiderPaneService.state();
      if (state.index?.key !== this.spiderPaneIndex?.key || state.unavailable !== this.spiderPaneUnavailable) this.spiderPaneRevision = (this.spiderPaneRevision ?? 0) + 1;
      this.spiderPaneIndex = state.index; this.spiderPaneSnapshot = state.snapshot; this.spiderPaneUnavailable = state.unavailable;
      this.spiderSyncAgentExits();
    };
    this.spiderPaneService ??= createPaneServiceState(p, { exec, timer: this.spiderFeedTimer, request: requestPaneService, index: indexPaneNavigation, refreshMs: FEED_REFRESH_MS, staleMs: FEED_DISCONNECT_MS, changed: () => {
      if (this.spiderClosed) return; updatePane();
      if (this.spiderPaneUnavailable && !this.spiderFeedError) this.spiderFeedError = "Pane service unavailable; run doctor";
      else if (!this.spiderPaneUnavailable && this.spiderFeedError === "Pane service unavailable; run doctor") this.spiderFeedError = null;
      this.spiderRequestRefresh();
    } });
    updatePane();
    return this.spiderPaneService.refresh();
  }

  spiderWatchAgentExits(root, paths) {
    if (!spiderProps().paneServiceConfigured) return;
    this.spiderExitVisibility ??= createAgentExitVisibility();
    this.spiderExitReads ??= watchAgentExits(root, readTextFile, parseFeed, feed => {
      const labels = spiderProps().labelContract?.labels;
      if (labels && this.spiderExitVisibility.observe(feed, this.spiderPaneSnapshot, this.spiderConnections?.coreId,
        this.spiderExitMoves, () => ({ agents: this.spiderRows("agent", agents), terminals: this.spiderRows("terminal", terminals) }), labels)) this.spiderInvalidateExitModel();
    });
    this.spiderExitReads.changed(paths);
  }

  spiderSyncAgentExits() {
    if (this.spiderExitVisibility?.reconcile(this.spiderPaneSnapshot, this.spiderConnections?.coreId, this.spiderExitMoves)) this.spiderInvalidateExitModel();
  }

  spiderInvalidateExitModel() {
    this.spiderPaneRevision = (this.spiderPaneRevision ?? 0) + 1;
    if (this.spiderRefreshBuilding) {
      // All remaining chunks of this build use its old snapshot.
      this.spiderRefreshTimer?.cancel?.();
      this.spiderRefreshing = false; this.spiderRefreshBuilding = false;
      this.spiderRefreshDirty = false; this.spiderExpansionDirty = false;
    }
    this.spiderRequestRefresh();
  }

  spiderProjectNavigation(snapshot, index, focus, now) {
    const p = spiderProps(), coreId = this.spiderConnections?.coreId;
    const visible = this.spiderExitVisibility?.project(index.snapshot, coreId, snapshot.agents, snapshot.terminals, p.labelContract.labels);
    const input = { ...snapshot, paneSnapshot: index.snapshot, ...visible, coreId,
      destination: focus?.space && focus?.tab ? { space: focus.space, tab: focus.tab } : null,
      contract: p.labelContract, now, completedHours: p.retention?.completedHours ?? 24,
      completedRows: p.retention?.completedRows ?? 50, includeRetained: false };
    input.paneServiceConfigured = this.spiderPaneService?.state().configured ?? false;
    const targets = disableUnavailableRemoteActions(projectNavigation(input), this.spiderPaneService?.state().unavailable, input.coreId), list = navigationAgents(input, targets);
    const owners = new Map(list.filter(a => a.navigation).map(a => [a.address, a.navigation]));
    const children = new Map();
    for (const target of targets) if (target.ownerId) {
      if (!children.has(target.ownerId)) children.set(target.ownerId, []);
      children.get(target.ownerId).push(target);
    }
    this.spiderSubagentOpens?.reconcile(key => {
      if (index !== this.spiderPaneIndex || this.spiderPaneUnavailable || this.spiderPaneService?.state().unavailable || index.snapshot?.complete !== true || index.snapshot.omittedRows !== 0) return "waiting";
      const source = index.sources.get(key.sessionId), target = source?.target;
      if (!target || source.unavailableReason) return "waiting";
      if (source.generation !== key.generation || target.coreId !== key.coreId || target.terminalId !== key.terminalId || target.createdMs !== key.createdMs) return "replaced";
      if (!source.children.some(row => row.runId === key.runId)) return "replaced";
      let child = targets.find(row => row.id === `run:${key.sessionId}:${key.runId}`);
      if (!child && source.children.some(row => row.runId === key.runId)) {
        child = disableUnavailableRemoteActions(projectNavigation({ ...input, paneSnapshot: { ...index.snapshot, rows: [source] }, includeRetained: true }),
          this.spiderPaneService?.state().unavailable, input.coreId).find(row => row.id === `run:${key.sessionId}:${key.runId}`);
      }
      return this.spiderChildReady(child, key, snapshot.panes) ? "open" : "waiting";
    });
    return { input, index, list, owners, children };
  }

  spiderCurrentNavigation(all) {
    if (!this.spiderPaneIndex) return null;
    const snapshot = { agents: agents(), terminals: all, panes: panes(), spaces: spaces(), machines: machines(), feeds: this.spiderFeeds ?? [] };
    return this.spiderProjectNavigation(snapshot, this.spiderPaneIndex, focused(), Date.now());
  }

  projectChildren(all, addr) {
    const cache = this.spiderRenderRows;
    if (cache?.has(addr)) return cache.get(addr);
    const context = this.spiderRenderSnapshot?.paneNavigation ?? (!this.spiderRenderSnapshot ? this.spiderCurrentNavigation(all) : null);
    if (context) {
      const owner = context.owners.get(addr), shown = this.spiderShowFinished?.has(addr);
      let targets = owner ? context.children.get(owner.id) ?? [] : [];
      if (owner?.sessionId && shown && context.index.hidden.get(owner.sessionId)) {
        const source = context.index.sources.get(owner.sessionId);
        targets = disableUnavailableRemoteActions(projectNavigation({ ...context.input, paneSnapshot: { ...context.input.paneSnapshot, rows: [source] }, includeRetained: true }), this.spiderPaneService?.state().unavailable, context.input.coreId)
          .filter(row => row.ownerId === owner.id);
      }
      const activity = context.activity?.get(owner?.sessionId);
      targets = sidebarActivityChildren(targets, activity, shown);
      const rows = targets.map(row => ({ kind: row.kind, key: row.id, name: row.name, status: row.status === "running" ? "working" : row.status === "failed" ? "error" : row.status, address: row.terminal ?? row.id,
        originalAddress: row.terminal, machine: row.machine, retained: row.retained || row.kind === "console" && row.status === "retained, not open",
        sessionId: row.sessionId, runId: row.kind === "subagent" ? row.id.slice(`run:${row.sessionId}:`.length) : null, presentationId: row.presentationId,
        action: row.action, displayOnly: row.displayOnly, terminal: row.kind === "console" ? { state: row.status === "open" ? "live" : "finished" } : null,
        parentKey: null, depth: 0, navigationId: row.id }));
      if (this.spiderRenderSummaries && !shown) this.spiderRenderSummaries.set(addr, activity?.finished
        ? activity.finished.length + context.index.hiddenConsoles.get(owner.sessionId) : context.index.hidden.get(owner?.sessionId) ?? 0);
      cache?.set(addr, rows);
      return rows;
    }
    const p = spiderProps();
    const snapshot = this.spiderRenderSnapshot;
    /* spider-look:a-agents-child-availability */const layouts = this.machineLayouts(all);
    const ownerMachine = addr.includes("/") ? addr.split("/")[0] : null;
    const ownerUnavailable = ownerMachine && layouts.find(machine => machine.name === ownerMachine)?.layout === "unavailable";
    const summary = this.spiderRenderSummaries && !this.spiderShowFinished?.has(addr) ? {} : null;
    const rows = this.spiderRows("projection", () => agentChildRows(projectAgentChildren(all, snapshot?.feeds ?? this.spiderFeeds ?? [], addr, this.spiderChildIndex?.labelContract ?? p.labelContract, { ...p.retention, localMachineName: p.localMachineName, machines: layouts, now: this.spiderModelNow ?? Date.now(), index: this.spiderChildIndex, finishedSummary: summary, folded: this.folded, expandedConsoles: this.expandedConsoles, expandedSubagents: this.expandedSubagents }), kind => (this.spiderRowDiagnostics ??= new Set()).add(kind)).map(row => {
      if (ownerUnavailable && row.action?.kind === "ipc") return { ...row, status: "unreachable", action: null };
      const address = row.originalAddress ?? row.address;
      if (row.kind !== "native" || typeof address !== "string" || !address.includes("/")) return row;
      const name = address.split("/")[0];
      return layouts.find(machine => machine.name === name)?.layout === "unavailable" ? { ...row, status: "unreachable", action: null } : row;
    }));
    if (summary) this.spiderRenderSummaries.set(addr, summary.hiddenFinished ?? 0);
    cache?.set(addr, rows);
    return rows;
  }

  async reloadSpiderFeeds() {
    if (this.spiderClosed) return;
/* spider-look:b-navigation-reload-guard */    const now = Date.now();
    if (this.spiderLoading) {
      if (now - (this.spiderLoadingAt ?? -Infinity) <= FEED_DISCONNECT_MS) return;
      const stalled = this.spiderReader;
      this.spiderReader = null;
      void stalled?.close?.().catch(() => {});
    } else if (/* spider-look:b-move-feed-interval */!moveFeedDue(this)) return;
    const loadId = this.spiderLoadId = (this.spiderLoadId ?? 0) + 1;
    this.spiderLoading = true;
    this.spiderLoadingAt = now;
    this.spiderReloadAt = now;
    try {
      const p = spiderProps();
      if (!p.feedRoot || !p.nodePath) { this.spiderFeeds = []; this.spiderFeedError = "Session feeds not configured; run doctor"; return; }
      this.spiderReader ??= createFeedReader(p, { exec, fetch: (url, options) => fetch(url, options), timer: this.spiderFeedTimer });
      /* spider-look:b-navigation-refresh */void this.spiderRefreshPaneService(p);
      const loaded = await this.spiderReader.read();
      if (p.moveMenu) {
        if (this.spiderClosed || loadId !== this.spiderLoadId) return;
        await this.spiderRefreshPaneService(p);
      }
      const paneError = this.spiderPaneUnavailable ? "Pane service unavailable; run doctor" : null;
      if (this.spiderClosed || loadId !== this.spiderLoadId) return;
      /* spider-look:a-agents-model-feed-stamps *//* spider-look:b-move-feed-observe */this.spiderFeeds = loaded.feeds;
      this.spiderMoveDisplays?.observe(loaded.moves, loaded.feeds);
      this.spiderFeedComplete = loaded.errors.length === 0;
      this.spiderFeedStamps = this.spiderReader?.stamps?.() ?? null;
      this.spiderFeedsLoaded = true;
      /* spider-look:b-navigation-feed-error */this.spiderContentTimes = this.spiderReader.contentTimes?.();
      this.spiderReadErrors = new Set(loaded.errors.map(error => error.source));
      this.spiderExitMoves = loaded.moves ?? this.spiderExitMoves;
      this.spiderSyncAgentExits();
      this.spiderFeedError = loaded.errors[0]?.message ?? paneError;
    /* spider-look:a-notification-arrival */      this.spiderNotificationSound ??= createNotificationSound({ shared, setShared, playSound: spiderPlaySound, props: spiderProps, report: message => { this.spiderFeedError = message; } });
      this.spiderNotificationSound.observe(loaded);
      this.spiderDecisionToasts ??= createDecisionToasts({ shared, setShared, notify: spiderPostToast, report: message => { this.spiderFeedError = message; } });
      this.spiderDecisionToasts.observe(loaded);
    /* spider-look:a-agents-model-feed-failure */} catch { if (loadId !== this.spiderLoadId) return; this.spiderReadErrors = null; this.spiderFeedComplete = false; this.spiderFeedError = "Session feeds unavailable; run doctor"; }
    finally { if (loadId === this.spiderLoadId) this.spiderLoading = false; }
  }

  /* spider-look:a-agents-close */async close() { /* spider-look:b-pane-service-close */this.spiderClosed = true; this.spiderMoveFeedTimer?.cancel?.(); this.spiderMoveDisplays?.close(); this.spiderPaneService?.close(); this.spiderSubagentOpens?.close(); this.spiderRefreshTimer?.cancel?.(); this.spiderConnections?.close(); this.spiderWatch?.cancel?.(); await this.spiderReader?.close(); }

  spiderQueueModelTask(callback) {
    this.spiderRefreshTimer = this.spiderFeedTimer.after(0, cx => {
      let complete = false;
      try { callback(cx); complete = true; }
      finally { if (!complete) { this.spiderRefreshing = false; this.spiderRefreshBuilding = false; this.spiderExpansionDirty = false; } }
    });
  }

  spiderRequestRefresh() {
    if (!this.spiderModelEnabled || this.spiderClosed) return;
    if (this.spiderRefreshing) { if (this.spiderRefreshBuilding) this.spiderRefreshDirty = true; return; }
    this.spiderRefreshing = true;
    this.spiderQueueModelTask(cx => this.spiderBuildModel(cx));
  }

  spiderBuildModel(cx, immediate = false) {
    if (this.spiderClosed) { this.spiderRefreshing = false; return; }
    this.spiderRefreshBuilding = true;
    const p = spiderProps(), diagnostics = new Set(), previousDiagnostics = this.spiderRowDiagnostics;
    if (!p.labelContract) { this.spiderRefreshing = false; this.spiderRefreshBuilding = false; return; }
    this.spiderRowDiagnostics = diagnostics;
    let input;
    try {
      const manager = this.spiderConnections;
      const records = manager?.machines ?? [];
      const connections = manager ? [manager.observed, manager.coreId, manager.snapshot, records,
        records.map(record => [record.name, manager.repair(record.name)])] : null;
      input = {
        agents: this.spiderRows("agent", agents), terminals: this.spiderRows("terminal", terminals),
        spaces: this.spiderRows("space", spaces), panes: this.spiderRows("pane", panes),
        machines: this.spiderRows("machine", machines), feeds: this.spiderFeeds ?? [], feedStamps: this.spiderFeedStamps,
        focus: this.spiderRows("focus", () => [focused()])[0] ?? null,
        connections, error: this.spiderFeedError ?? null, completedRows: p.retention?.completedRows ?? 50,
        contract: p.labelContract, configuredMachines: p.machines,
      };
    } finally { this.spiderRowDiagnostics = previousDiagnostics; }
    input.diagnostics = [...diagnostics].sort();
    const now = Date.now(), key = agentModelInputKey(input, now, p.retention?.completedHours ?? 24, this.spiderFeedKeys ??= new Map());
    /* spider-look:b-navigation-model-key */const check = sidebarActivitySources(this.spiderPaneIndex, input, this.spiderConnections?.coreId, now, this.spiderContentTimes, key, this.spiderActivityCheck, !this.spiderPaneUnavailable, this.spiderReadErrors);
    this.spiderActivityCheck = check;
    const inputKey = key === null ? null : JSON.stringify([key, check?.signature, Boolean(this.spiderFeedsLoaded), Boolean(this.spiderLoading), Boolean(this.spiderFeedComplete)]);
    const paneIndex = this.spiderPaneIndex, paneRevision = this.spiderPaneRevision ?? 0;
    /* spider-look:b-navigation-model-unchanged */if (inputKey !== null && inputKey === this.spiderModel?.inputKey && paneRevision === this.spiderModel?.paneRevision) {
      this.spiderRefreshing = false;
      this.spiderRefreshBuilding = false;
      if (this.spiderRefreshDirty) { this.spiderRefreshDirty = false; this.spiderRequestRefresh(); }
      return;
    }
    const snapshot = agentRenderInputs(input, kind => diagnostics.add(kind));
    if (!immediate && this.spiderFeedsLoaded && this.spiderFeedComplete && !this.spiderLoading && !input.error
      && !diagnostics.has("feed") && !diagnostics.has("run") && snapshot.feeds.every(feed => feed.runs.truncated === false && feed.runs.total === feed.runs.rows.length)) {
      const available = new Set();
      for (const feed of snapshot.feeds) for (const run of feed.runs.rows) available.add(run.id);
      let changed = false;
      for (const key of this.expandedSubagents) if (!available.has(key)) { this.expandedSubagents.delete(key); changed = true; }
      if (changed) try { localStorage.setItem("spider.subagents.expanded", JSON.stringify([...this.expandedSubagents])); } catch {}
    }
    /* spider-look:b-navigation-list */const paneNavigation = paneIndex ? this.spiderProjectNavigation(snapshot, paneIndex, input.focus, now) : null;
    if (paneNavigation) {
      // Publish only the home hints that survived presentation and inventory matching, including a leftover whose row yielded to its session's own pane.
      const homes = paneNavigation.list.flatMap(a => [...(a.navigation?.groupMachine ? [[a.address, a.navigation.groupMachine]] : []),
        ...(a.navigation?.leftoverHomes ?? []).map(home => [home.address, home.machine])]);
      paneNavigation.leftoverHomes = homes.length ? Object.fromEntries(homes.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : null;
      snapshot.paneNavigation = paneNavigation;
    }
    /* spider-look:b-native-list-fallback */const list = paneNavigation?.list ?? filterTopLevelAgents(snapshot.agents, snapshot.terminals, p.labelContract);
    /* spider-look:b-navigation-activity */if (paneNavigation && check?.choices.size) {
      paneNavigation.activity = sidebarActivity(check.choices, snapshot.feeds);
      for (const agent of list) {
        const activity = paneNavigation.activity.get(agent.navigation?.sessionId);
        if (activity) agent.status = activity.status;
      }
    }
    const listed = new Map(list.map(agent => [agent.address, agent.status]));
    const rows = new Map();
    this.spiderRenderSnapshot = snapshot;
    this.spiderRenderRows = rows;
    this.spiderModelNow = now;
    let layouts, parked;
    try { layouts = this.machineLayouts(snapshot.terminals); parked = this.parkedSessions(); }
    finally { this.spiderRenderSnapshot = null; this.spiderRenderRows = null; this.spiderModelNow = null; }
    const owners = [...new Set([...list.map(agent => agent.address), ...parked.map(target => target.terminal).filter(Boolean)])];
    const trees = new Map();
    for (const owner of owners) if (this.spiderModel?.trees.has(owner)) trees.set(owner, new Map(this.spiderModel.trees.get(owner)));
    /* spider-look:b-navigation-model-job */const job = { inputKey, paneRevision, now, snapshot, list, listed, rows, parked, layouts, diagnostics,
      connections: input.connections, error: input.error, contract: input.contract, owners, index: 0, treeIndex: 0, stats: new Map(),
      rowKeys: new Map(), trees, childOwners: new Map(), groupOwners: new Map(), hiddenFinished: new Map(), subagentKeys: new Map(), subagentStates: new Map(),
      childIndex: indexAgentChildren(snapshot.terminals, snapshot.feeds, p.labelContract) };
    if (immediate && this.spiderFeedsLoaded && this.expandedSubagents.size) job.inputKey = null;
    this.spiderBuildChunk(job, cx, immediate);
  }

  spiderBuildChunk(job, cx, immediate = false) {
    if (this.spiderClosed) { this.spiderRefreshing = false; this.spiderRefreshBuilding = false; return; }
    const previousDiagnostics = this.spiderRowDiagnostics;
    this.spiderRowDiagnostics = job.diagnostics;
    this.spiderRenderSnapshot = job.snapshot;
    this.spiderRenderRows = job.rows;
    this.spiderRenderSummaries = job.hiddenFinished;
    this.spiderChildIndex = job.childIndex;
    this.spiderModelLayouts = job.layouts;
    this.spiderModelNow = job.now;
    try {
      const start = Date.now();
      let count = 0;
      while (job.index < job.owners.length && (immediate || (count < 8 && (count === 0 || Date.now() - start < 15)))) {
        count++;
        const owner = job.owners[job.index++];
        let rows = this.projectChildren(job.snapshot.terminals, owner);
        const key = agentModelRowKey(rows), previous = this.spiderModel?.rows.get(owner);
        const listedChanged = previous && rows.some(row => job.listed.get(row.address) !== this.spiderModel.listed.get(row.address));
        if (previous && !listedChanged && key !== null && key === this.spiderModel?.rowKeys.get(owner)) {
          rows = previous; job.rows.set(owner, rows);
        }
        job.rowKeys.set(owner, key);
        job.stats.set(owner, { ...agentModelChildStats(rows, job.listed, RANK), machine: machineGroupCounts(rows) });
        this.spiderIndexTreeOwner(job, owner, rows);
      }
    } finally {
      this.spiderRenderSnapshot = null;
      this.spiderRenderRows = null;
      this.spiderRenderSummaries = null;
      this.spiderChildIndex = null;
      this.spiderModelLayouts = null;
      this.spiderModelNow = null;
      this.spiderRowDiagnostics = previousDiagnostics;
    }
    if (job.index < job.owners.length) {
      this.spiderQueueModelTask(cx => this.spiderBuildChunk(job, cx));
      return;
    }
    this.spiderBuildTrees(job, cx, immediate);
  }

  spiderCompleteModel(job, cx, immediate = false) {
    if (this.spiderExpansionDirty) {
      this.spiderExpansionDirty = false;
      this.spiderRefreshDirty = false;
      this.spiderRefreshing = false;
      this.spiderRefreshBuilding = false;
      this.spiderRequestRefresh();
      return;
    }
    const previous = this.spiderModel;
    job.sessionNames = new Map();
    for (const feed of job.snapshot.feeds) if (feed.owner.name && !job.sessionNames.has(feed.owner.terminal.address)) job.sessionNames.set(feed.owner.terminal.address, feed.owner.name);
    job.terminalsByAddress = new Map();
    for (const terminal of job.snapshot.terminals) if (!job.terminalsByAddress.has(terminal.address)) job.terminalsByAddress.set(terminal.address, terminal);
    job.tabCounts = new Map();
    for (const agent of job.list) job.tabCounts.set(agent.tab, (job.tabCounts.get(agent.tab) ?? 0) + 1);
    job.outputKey = agentModelOutputKey(job);
    this.spiderModel = job;
    this.spiderRefreshing = false;
    this.spiderRefreshBuilding = false;
    if (!immediate && (!previous || job.outputKey === null || previous.outputKey !== job.outputKey)) cx.notify();
    if (immediate && this.spiderFeedsLoaded && this.expandedSubagents.size) this.spiderRefreshDirty = true;
    if (this.spiderRefreshDirty) { this.spiderRefreshDirty = false; this.spiderRequestRefresh(); }
  }

  spiderTreeStates(model) {
    return agentModelTreeStates(model, this.folded, this.expandedConsoles ?? new Set(),
      this.expandedConsoleGroups ?? new Set(), this.spiderShowFinished ?? new Set(), model.subagentStates);
  }

  spiderIndexTreeOwner(job, owner, rows) {
    const add = (index, key) => {
      if (!index.has(key)) index.set(key, new Set());
      index.get(key).add(owner);
    };
    const expanded = new Set();
    for (const row of rows) {
      add(job.childOwners, row.key);
      if (row.kind === "console") add(job.groupOwners, `console-group:${JSON.stringify([owner, row.parentKey])}`);
      if (row.kind === "subagent" && this.expandedSubagents?.has(row.key)) expanded.add(row.key);
    }
    const previous = this.spiderModel?.subagentKeys.get(owner);
    const same = previous && previous.size === expanded.size && [...expanded].every(key => previous.has(key));
    job.subagentKeys.set(owner, expanded);
    if (expanded.size) job.subagentStates.set(owner, same ? this.spiderModel.subagentStates.get(owner) : String(this.spiderSubagentRevision = (this.spiderSubagentRevision ?? 0) + 1));
    else job.subagentStates.delete(owner);
  }

  spiderRecordSubagentExpansion(key) {
    const model = this.spiderModel;
    if (!model) return;
    for (const owner of model.childOwners.get(key) ?? []) {
      const expanded = model.subagentKeys.get(owner);
      if (!expanded) continue;
      if (this.expandedSubagents.has(key)) expanded.add(key); else expanded.delete(key);
      if (expanded.size) model.subagentStates.set(owner, String(this.spiderSubagentRevision = (this.spiderSubagentRevision ?? 0) + 1));
      else model.subagentStates.delete(owner);
    }
  }

  spiderBuildTrees(job, cx, immediate = false) {
    if (this.spiderClosed) { this.spiderRefreshing = false; this.spiderRefreshBuilding = false; return; }
    this.spiderRenderSnapshot = job.snapshot;
    this.spiderRenderRows = job.rows;
    this.spiderRenderTrees = job.trees;
    this.spiderRenderHidden = job.hiddenFinished;
    this.spiderRenderTreeStates = this.spiderTreeStates(job);
    this.spiderRenderListed = job.listed;
    try {
      const start = Date.now();
      let count = 0;
      while (job.treeIndex < job.owners.length && (immediate || (count < 8 && (count === 0 || Date.now() - start < 15)))) {
        count++;
        this.tree(job.snapshot.terminals, job.owners[job.treeIndex++]);
      }
    } finally {
      this.spiderRenderSnapshot = null;
      this.spiderRenderRows = null;
      this.spiderRenderTrees = null;
      this.spiderRenderHidden = null;
      this.spiderRenderTreeStates = null;
      this.spiderRenderListed = null;
    }
    if (job.treeIndex < job.owners.length) {
      this.spiderQueueModelTask(cx => this.spiderBuildTrees(job, cx));
      return;
    }
    this.spiderCompleteModel(job, cx, immediate);
  }

  spiderPrepareTree(owner) {
    if (this.spiderRefreshBuilding) this.spiderExpansionDirty = true;
    /* spider-look:b-navigation-collapse */const model = this.spiderModel;
    if (!model?.rows.has(owner)) return;
    if (model.snapshot.paneNavigation && !this.spiderShowFinished?.has(owner) && !model.hiddenFinished.has(owner)) {
      for (const row of model.rows.get(owner)) {
        const owners = model.childOwners.get(row.key);
        owners?.delete(owner);
        if (owners?.size === 0) model.childOwners.delete(row.key);
        if (row.kind === "console") {
          const key = `console-group:${JSON.stringify([owner, row.parentKey])}`, groups = model.groupOwners.get(key);
          groups?.delete(owner);
          if (groups?.size === 0) model.groupOwners.delete(key);
        }
      }
      this.spiderRenderSnapshot = model.snapshot;
      this.spiderRenderSummaries = model.hiddenFinished;
      try {
        const rows = this.projectChildren(model.snapshot.terminals, owner);
        model.rows.set(owner, rows);
        model.rowKeys.set(owner, agentModelRowKey(rows));
        model.stats.set(owner, { ...agentModelChildStats(rows, model.listed, RANK), machine: machineGroupCounts(rows) });
        this.spiderIndexTreeOwner(model, owner, rows);
        model.outputKey = agentModelOutputKey(model);
      } finally {
        this.spiderRenderSnapshot = null;
        this.spiderRenderSummaries = null;
      }
    }
    if (this.spiderShowFinished?.has(owner) && model.hiddenFinished.has(owner)) {
      this.spiderRenderSnapshot = model.snapshot;
      this.spiderChildIndex = model.childIndex;
      this.spiderModelLayouts = model.layouts;
      this.spiderModelNow = Date.now();
      try {
        const rows = this.projectChildren(model.snapshot.terminals, owner);
        model.rows.set(owner, rows);
        model.rowKeys.set(owner, agentModelRowKey(rows));
        model.stats.set(owner, { ...agentModelChildStats(rows, model.listed, RANK), machine: machineGroupCounts(rows) });
        model.hiddenFinished.delete(owner);
        this.spiderIndexTreeOwner(model, owner, rows);
        model.outputKey = agentModelOutputKey(model);
      } finally {
        this.spiderRenderSnapshot = null;
        this.spiderChildIndex = null;
        this.spiderModelLayouts = null;
        this.spiderModelNow = null;
      }
    }
    this.spiderRenderSnapshot = model.snapshot;
    this.spiderRenderRows = model.rows;
    this.spiderRenderTrees = model.trees;
    this.spiderRenderHidden = model.hiddenFinished;
    this.spiderRenderTreeStates = this.spiderTreeStates(model);
    try { this.tree(model.snapshot.terminals, owner); }
    finally {
      this.spiderRenderSnapshot = null;
      this.spiderRenderRows = null;
      this.spiderRenderTrees = null;
      this.spiderRenderHidden = null;
      this.spiderRenderTreeStates = null;
    }
  }

  spiderDurationKey(now) {
    return JSON.stringify((this.spiderModel?.list ?? []).map(agent => [agent.address, duration(now - this.since(agent))]));
  }

  machineLayouts(all) {
    if (this.spiderModelLayouts) return this.spiderModelLayouts;
    if (this.spiderRenderSnapshot && this.spiderModel?.snapshot === this.spiderRenderSnapshot) return this.spiderModel.layouts;
    const manager = this.spiderConnections, snapshot = manager?.snapshot ?? null;
    const layouts = (this.spiderRenderSnapshot?.machines ?? machines()).map(machine => ({ ...machine }));
    const known = new Set(layouts.map(machine => machine.name));
    const machineLabel = spiderProps().labelContract?.labels.machine ?? "spider.machine";
    for (const terminal of all) {
      const address = terminal.address;
      const name = typeof address === "string" && address.includes("/") ? address.split("/")[0] : terminal.labels?.[machineLabel];
      if (name && !known.has(name)) { known.add(name); layouts.push({ name, layout: "ready" }); }
    }
    return layouts.map(machine => {
      const record = manager?.machines.find(item => item.name === machine.name);
      const state = machineConnection(machine.name, snapshot);
      return { ...machine, layout: machine.name !== null && manager?.observed && state !== "connected" ? "unavailable" : machine.layout,
        ...(machine.name !== null && state !== "unknown" && record?.id ? { coreId: record.id } : {}) };
    });
  }

  currentChild(owner, key) {
    const all = this.spiderRenderSnapshot?.terminals ?? terminals();
    const previousSummaries = this.spiderRenderSummaries;
    if (!this.spiderRenderSnapshot && this.spiderModel && !this.spiderShowFinished?.has(owner)) this.spiderRenderSummaries = new Map();
    let row;
    try { row = this.projectChildren(all, owner).find(item => item.key === key); }
    finally { this.spiderRenderSummaries = previousSummaries; }
    if (!row || row.status === "unreachable" || !row.action) return null;
    const address = row.originalAddress ?? row.address;
    if (row.kind === "native" && typeof address === "string" && address.includes("/")) {
      const name = address.split("/")[0];
      if (this.machineLayouts(all).find(machine => machine.name === name)?.layout === "unavailable") return null;
    }
    return row;
  }

/* spider-look:b-navigation-parked */  parkedSessions() {
    if (this.spiderRenderSnapshot?.paneNavigation || !this.spiderRenderSnapshot && this.spiderPaneIndex) return [];
    if (this.spiderRenderSnapshot && this.spiderModel?.snapshot === this.spiderRenderSnapshot) return this.spiderModel.parked;
    const p = spiderProps(), manager = this.spiderConnections;
    if (!p.labelContract || !manager?.coreId) return [];
    const current = focused(), snapshot = this.spiderRenderSnapshot, all = snapshot?.terminals ?? terminals(), layouts = this.machineLayouts(all);
    return projectNavigation({ coreId: manager.coreId, localMachineName: p.localMachineName, destination: current?.space && current?.tab ? { space: current.space, tab: current.tab } : null,
      agents: snapshot?.agents ?? agents(), terminals: all, panes: snapshot?.panes ?? panes(), spaces: snapshot?.spaces ?? spaces(), feeds: snapshot?.feeds ?? this.spiderFeeds ?? [], contract: p.labelContract,
      machines: layouts, includeChildren: false, now: this.spiderModelNow ?? Date.now(), completedHours: p.retention?.completedHours ?? 24, completedRows: p.retention?.completedRows ?? 50 })
      .filter(target => target.kind === "agent" && target.ownerId === null && target.sessionId && target.pane === null && !target.retained);
  }

  async activateSession(sessionId) {
    if (this.spiderOpening.has(sessionId)) return;
    const target = this.parkedSessions().find(item => item.sessionId === sessionId && item.action?.kind === "ipc" && item.action.request?.op === "openSession");
    if (!target) return;
    const p = spiderProps();
    if (!p.nodePath || !p.cliPath) { this.spiderFeedError = "Session view unavailable; run doctor"; return; }
    this.spiderOpening.add(sessionId);
    try {
      const argv = panelIpcArgv(p.nodePath, p.cliPath, target.action.descriptor, target.action.request);
      const reply = await exec(argv[0], argv.slice(1), { timeout: 65000 });
      const result = parseSessionIpcReply(reply.stdout);
      this.spiderFeedError = result?.ok === false ? describeOpenFailure(result) : reply.code !== 0 || result?.ok !== true || result.op !== "openSession" ? "Session view unavailable; run doctor" : null;
    } catch { this.spiderFeedError = "Session view unavailable; run doctor"; }
    finally { this.spiderOpening.delete(sessionId); }
  }

  toggleCurrentConsoleGroup(key) {
    const contract = spiderProps().labelContract;
    if (!contract) return;
    const all = terminals();
    /* spider-look:b-navigation-console-owners */const owners = this.spiderModel?.groupOwners.get(key) ?? new Set([...(this.spiderModel?.list ?? filterTopLevelAgents(agents(), all, contract)).map(agent => agent.address),
      ...this.parkedSessions().map(target => target.terminal).filter(Boolean)]);
    for (const owner of owners) if (this.tree(all, owner).some(row => row.group?.key === key)) {
      this.expandedConsoleGroups = toggleConsoleGroup(this.expandedConsoleGroups, key);
      this.spiderPrepareTree(owner);
      return true;
    }
  }

/* spider-look:b-navigation-child-action */  spiderChildOpenKey(k) {
    if (k.kind !== "subagent" || !k.sessionId || !k.runId) return null;
    const source = this.spiderPaneIndex?.sources.get(k.sessionId), target = source?.target;
    if (!target || source.unavailableReason || !source.generation || typeof target.createdMs !== "number") return null;
    return { sessionId: k.sessionId, generation: source.generation, runId: k.runId,
      coreId: target.coreId, terminalId: target.terminalId, createdMs: target.createdMs };
  }

  spiderChildBindingMatches(k, key) {
    const binding = this.spiderPaneIndex?.snapshot?.presentations.find(row => row.id === k?.presentationId);
    return binding?.role === "subagent" && binding.visibility === "visible" && binding.launch === "acknowledged"
      && binding.target.coreId === key.coreId && binding.target.sessionId === key.sessionId && binding.target.generation === key.generation && binding.target.runId === key.runId;
  }

  spiderChildReady(k, key, observedPanes) {
    if (!this.spiderChildBindingMatches(k, key)) return false;
    const binding = this.spiderPaneIndex.snapshot.presentations.find(row => row.id === k.presentationId);
    const coreId = this.spiderConnections?.coreId;
    let display = binding.mode === "proxy" ? binding.proxy : binding.target.alias === null && (!coreId || binding.target.coreId === coreId) ? binding.target.address : null;
    if (display && coreId && display.startsWith(coreId + "/")) display = display.slice(coreId.length + 1);
    return Boolean(display && !display.includes("/") && observedPanes.some(pane => pane.terminal === display));
  }

  spiderChildOpenLabel(k) {
    const key = this.spiderChildOpenKey(k);
    if (!key) return null;
    if (this.spiderChildReady(k, key, this.spiderRenderSnapshot?.panes ?? panes())) return "Open";
    const state = this.spiderSubagentOpens?.state(key);
    return state?.kind === "opening" ? "Opening" : state?.reason ?? null;
  }

  openChild(k) {
    if (k.action?.kind === "pane" && k.action.request?.op === "open-auxiliary" && k.action.request.view?.kind === "subagent" && k.action.request.mode !== "automatic") {
      const key = this.spiderChildOpenKey(k), request = k.action.request;
      if (!key || key.generation !== request.generation || key.runId !== request.view.runId) return;
      this.spiderSubagentOpens ??= createSubagentOpenState({ timer: this.spiderFeedTimer,
        changed: () => { if (this.spiderClosed) return; this.spiderPaneRevision = (this.spiderPaneRevision ?? 0) + 1; this.spiderRequestRefresh();
          this.spiderFeedTimer.after(0, cx => { if (!this.spiderClosed) cx.notify(); }); },
        refresh: () => { void this.spiderRefreshPaneService(); } });
      return this.spiderSubagentOpens.open(key, () => requestPaneService(spiderProps(), exec, request, { allowInProgress: true }));
    }
    if (k.action?.kind === "pane") return requestPaneService(spiderProps(), exec, k.action.request).catch(error => { this.spiderFeedError = String(error?.message ?? "Pane unavailable"); });
    if (k.action?.kind === "focus") {
      if (k.kind === "subagent" && k.sessionId) {
        const key = this.spiderChildOpenKey(k);
        if (!key || !this.spiderChildBindingMatches(k, key)) return;
      }
      run("pane.focus", { pane: k.action.pane }); return;
    }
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

/* spider-look:b-navigation-peek */  sidebarPaneUnavailable() {
    herdr.notify({ title: "Agent pane unavailable", level: "info" });
  }

  sidebarSessionPane(a, session, current) {
    const machine = address => address.includes("/") ? address.split("/")[0] : null;
    const placements = new Map(panes().map(pane => [pane.pane, pane.terminal]));
    const shown = new Map(agents().map(agent => [agent.address, agent]));
    const placed = new Map([...shown.values()]
      .filter(agent => agent.pane && !placements.has(agent.pane)).map(agent => [agent.address, agent]));
    for (const [pane, address] of placements) {
      if (address) placed.set(address, { ...shown.get(address), address, pane });
    }
    const eligible = filterTopLevelAgents([...placed.values()], current, spiderProps().labelContract);
    const records = new Map(current.map(t => [t.address, t]));
    const matches = eligible.filter(agent => {
      const t = records.get(agent.address);
      return machine(agent.address) === machine(a.address) && t?.state === "live" && t.labels?.["spider.session"] === session;
    });
    const exact = matches.find(agent => agent.address === a.address);
    if (exact) return exact.pane;
    if (matches.length) return matches.length === 1 ? matches[0].pane : null;
    // The old pane can stay visible while the machine's listing is unavailable.
    const held = placements.get(a.pane);
    const term = records.get(held);
    if (held && eligible.some(agent => agent.address === held) && machine(held) === machine(a.address)
      && (term ? term.labels?.["spider.session"] === session : held === a.address)) return a.pane;
    return null;
  }

  clickSidebarAgent(a, canFocus, listed) {
    const session = listed.find(t => t.address === a.address)?.labels?.["spider.session"];
    const current = terminals();
    if (session) {
      if (this.spiderPaneIndex?.sources.get(session)?.unavailableReason) { this.sidebarPaneUnavailable(); return; }
      const pane = this.sidebarSessionPane(a, session, current);
      if (pane) { run("pane.focus", { pane }); return; }
      if (!a.navigation || !current.some(t => t.address === a.address && t.state === "live" && t.labels?.["spider.session"] === session)) {
        this.sidebarPaneUnavailable();
        return;
      }
    }
    if (!canFocus()) { this.sidebarPaneUnavailable(); return; }
    if (a.navigation) { void this.peek(a.address, true); return; }
    const pane = current.some(t => t.address === a.address && t.state === "live")
      ? agents().find(agent => agent.address === a.address)?.pane : null;
    if (pane) run("pane.focus", { pane });
    else this.sidebarPaneUnavailable();
  }

  async peek(addr, sidebar = null) {
    const current = terminals();
    const context = this.spiderCurrentNavigation(current);
    if (context) {
      const target = context.owners.get(addr);
      if (target?.action?.kind === "focus") { run("pane.focus", { pane: target.action.pane }); return; }
      if (target?.action?.kind !== "pane") {
        if (sidebar) this.sidebarPaneUnavailable();
        return;
      }
      try { await requestPaneService(spiderProps(), exec, target.action.request); this.spiderReloadAt = null; await this.reloadSpiderFeeds(); }
      catch (error) { this.spiderFeedError = String(error?.message ?? "Pane unavailable"); }
      return;
    }
    if (sidebar) { this.sidebarPaneUnavailable(); return; }
    /* spider-look:b-native-viewer-peek */if (this.spiderModel?.snapshot?.paneNavigation) return;
    run("terminal.peek", { terminal: addr });
  }

  // Live sub-agents of `addr`, depth first, each with the tree lines in front of it.
/* spider-look:combined-tree */  /* spider-look:a-agents-console-groups-tree */tree(all, addr, lead = []) {
    const contract = spiderProps().labelContract;
    if (!contract) return [];
    const rows = this.projectChildren(all, addr);
    let variants = this.spiderRenderTrees?.get(addr);
    if (this.spiderRenderTrees && !variants) { variants = new Map(); this.spiderRenderTrees.set(addr, variants); }
    const cacheKey = JSON.stringify(lead), hiddenFinished = this.spiderRenderHidden?.get(addr) ?? 0;
    const state = JSON.stringify([this.spiderRenderTreeStates?.get(addr) ?? "", hiddenFinished]);
    let cached = variants?.get(cacheKey);
    if ((!cached || cached.rows !== rows || cached.state !== state) && lead.length) {
      const base = variants?.get("[]");
      if (base && base.rows === rows && base.state === state) {
        cached = { ...base, result: base.result.map(item => ({ ...item, lines: [...lead, ...item.lines] })) };
        variants.set(cacheKey, cached);
      }
    }
    if (cached && cached.rows === rows && cached.state === state) {
      (this.spiderHiddenFinished ??= new Map()).set(addr, cached.hidden);
      return cached.result;
    }
    const hidden = new Set(), byKey = new Map(rows.map(row => [row.key, row]));
    const selected = selectAgentChildren(rows, [...(this.expandedConsoles ?? [])]).filter(row => {
      const parent = byKey.get(row.parentKey);
      const folded = parent?.kind === "subagent" ? !this.expandedSubagents?.has(parent.key) : this.folded.has(row.parentKey);
      if (hidden.has(row.parentKey) || folded) { hidden.add(row.key); return false; }
      return true;
    });
    const live = new Set(), hiddenStates = new Map();
    const listed = this.spiderRenderListed ?? this.spiderModel?.listed ?? this.listed ?? new Map();
    const normalized = row => kidStatus(row, listed);
    for (const row of rows) if (!row.retained) {
      for (let current = row; current && !live.has(current.key); current = byKey.get(current.parentKey)) live.add(current.key);
      const status = normalized(row);
      const rank = RANK[status] ?? 0;
      for (let current = byKey.get(row.parentKey); current && rank > (RANK[hiddenStates.get(current.key)] ?? 0); current = byKey.get(current.parentKey)) hiddenStates.set(current.key, status);
    }
    (this.spiderHiddenFinished ??= new Map()).set(addr, selected.filter(row => !live.has(row.key)).length + hiddenFinished);
    const showFinished = this.spiderShowFinished?.has(addr) ?? false;
    const activeParents = new Set(selected.filter(row => row.kind === "console" && !row.retained && row.status !== "unreachable" && row.terminal?.state === "live").map(row => row.parentKey));
    const hiddenConsoles = new Set();
    const visibleRows = showFinished ? selected : selected.filter(row => {
      if (hiddenConsoles.has(row.parentKey) || (row.kind === "console" && !activeParents.has(row.parentKey))) { hiddenConsoles.add(row.key); return false; }
      return live.has(row.key);
    });
    const visible = projectConsoleGroups(visibleRows, addr, this.expandedConsoleGroups ?? new Set(), live);
    const remaining = new Map(), stems = [];
    if (this.spiderHiddenFinished.get(addr) > 0) remaining.set(null, 1);
    for (const item of visible) {
      const parent = item.kind === "console-group" ? item.parentKey : item.row.parentKey;
      remaining.set(parent, (remaining.get(parent) ?? 0) + 1);
    }
    // Live unreachable consoles need a visible sibling group; retained ones can reveal history.
    const revealableConsoleParents = new Set(rows.filter(row => row.kind === "console" && !row.retained && row.status !== "unreachable" && row.terminal?.state === "live").map(row => row.parentKey));
    const childParents = new Set(rows.filter(row => row.kind !== "console" || showFinished || !live.has(row.key) || revealableConsoleParents.has(row.parentKey)).map(row => row.parentKey));
    const result = visible.map(item => {
      const row = item.kind === "console-group" ? item : item.row;
      const siblings = remaining.get(row.parentKey) - 1; remaining.set(row.parentKey, siblings);
      const lines = [...lead, ...stems.slice(0, row.depth), siblings ? "├" : "└"];
      stems[row.depth] = siblings ? "│" : ""; stems.length = row.depth + 1;
      if (item.kind === "console-group") return { group: item, lines };
      const hasChildren = childParents.has(row.key) || row.hasSummarizedChildren;
      const open = row.kind === "console" ? this.expandedConsoles?.has(row.key) : row.kind === "subagent" ? this.expandedSubagents?.has(row.key) : !this.folded.has(row.key);
      const ownState = normalized(row);
      return { t: { ...row.terminal, ...row, spider: row.kind !== "native" }, lines, hasChildren, open, hiddenState: row.kind === "subagent" && !open && (RANK[hiddenStates.get(row.key)] ?? 0) > Math.max(RANK.idle, RANK[ownState] ?? 0) ? hiddenStates.get(row.key) : null, owner: addr };
    });
    variants?.set(cacheKey, { rows, state, hidden: this.spiderHiddenFinished.get(addr), result });
    return result;
  }

  consoleGroupRow(t, item) {
    const group = item.group;
    const toggle = (_event, cx) => { cx.stop_propagation(); this.toggleCurrentConsoleGroup(group.key); cx.notify(); };
    const state = group.expanded ? "expanded" : "collapsed";
    return h_flex().id("console-group:" + encodeURIComponent(group.key)).relative().pl(40 + item.lines.length * 26).pr(8)
      .h(26).flex_none().gap(0).items_center().text_size(11.5).text_color(t.dim).cursor_pointer().tab_index(0)
      .accessibility_label("Consoles, " + group.count + ", " + state).tooltip(group.expanded ? "Hide consoles" : "Show consoles")
      .hover(s => s.bg(t.hover).text_color(t.foreground)).on_click(toggle)
      .on_key_down((event, cx) => { const key = event?.keystroke?.key ?? event?.key; if (key === "enter" || key === "space") toggle(event, cx); })
      .children(this.keylines(item.lines, 26, { first: 20 }))
      .when(group.expanded, el => el.children(this.keylines(["│"], 26, { x: 24 + item.lines.length * 26, start: 20 })))
      .child(div().absolute().left(4 + item.lines.length * 26).size(11).flex_none().flex().items_center().justify_center()
        .child(svg(`mods/spider-chrome/chevron-${group.expanded ? "down" : "right"}.svg`).size(11).flex_none()))
      .child(div().absolute().left(17 + item.lines.length * 26).size(14).flex_none()
        .child(svg(`mods/${spiderProps().modId ?? "spider-agents"}/list.svg`).size(14).flex_none().text_color(t.muted)))
      .child(div().id("console-group-count:" + encodeURIComponent(group.key)).px(6).h(16).rounded(999).bg(t.hover).text_size(10).text_color(t.dim).flex().items_center().child(String(group.count)));
  }

/* spider-look:finished-toggle-method */  finishedToggle(t, addr, groupLine = null) {
    const count = this.spiderHiddenFinished?.get(addr) ?? 0, open = this.spiderShowFinished?.has(addr) ?? false;
    if (!count) return [];
    const lines = [...(groupLine ? [groupLine === "├" ? "│" : ""] : []), "└"];
    return [h_flex().id(`finished-toggle-${addr}`).h(24).flex_none().relative().pl(19 + lines.length * 26).pr(8).gap(6).items_center().cursor_pointer()
      .text_size(11.5).text_color(t.dim).hover(el => el.bg(t.hover).text_color(t.foreground))
      .tooltip(open ? "Hide finished subagents" : "Show finished subagents")
      .on_click((_event, cx) => { const shown = (this.spiderShowFinished ??= new Set()); /* spider-look:a-agents-model-finished-click */open ? shown.delete(addr) : shown.add(addr); this.spiderPrepareTree(addr); cx.notify(); })
      .children(this.keylines(lines, 24, { first: 5 }))
      .child(svg(open ? `mods/${spiderProps().modId ?? "spider-agents"}/chevron-up.svg` : "mods/spider-chrome/chevron-right.svg").size(10).flex_none())
      .child(open ? "Hide finished" : `${count} finished`)];
  }

  keylines(lines, height = 26, options = {}) {
    return threadKeylines(div, lines, height, options);
  }

  subRow(t, s, shown, compact) {
    const k = s.t;
/* spider-look:child-status */    const st = k.spider ? (k.status === "error" ? "blocked" : k.status) : kidStatus(k, this.listed);
    /* spider-look:child-icon */const own = `mods/${spiderProps().modId ?? "spider-agents"}`;
    const kindIcon = { subagent: `${own}/bot.svg`, remote: "mods/spider-chrome/server.svg", console: `${own}/list.svg` }[k.kind];
    const pic = kindIcon ? svg(kindIcon).size(14).flex_none().text_color(t.muted) : (icon(k.program, 14, t.muted) ?? svg("mods/spider-chrome/terminal.svg").size(14).flex_none().text_color(t.muted));
    const on = k.address === shown;
    return h_flex()
      /* spider-look:child-id */.id(`sub-${k.key}`)
      /* spider-look:thread-indent */.relative().pl(40 + s.lines.length * 26)
      .pr(8)
/* spider-look:sidebar-agent-child-square */      .h(26)
      .flex_none()
/* spider-look:move-row-hook *//* spider-look:b-navigation-child-menu */      .gap(0)
      .items_center()
      .text_size(12.5)
      .when(!k.displayOnly && k.status !== "unreachable" && ["subagent", "console", "remote"].includes(k.kind), el => el.on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation(); openOverlay({ mod: "spider-agents", kind: "popup", width: 280, height: 420, props: { ...spiderProps(), modId: "spider-agents", moveMenu: { kind: k.kind, key: k.key, navigationId: k.navigationId, terminal: k.originalAddress ?? k.address, action: k.action, retained: k.retained } } });
      }))
      .when(on, (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover))
      /* spider-look:a-agents-child-open *//* spider-look:child-action */.when(Boolean(k.action) && k.status !== "unreachable" && (k.kind !== "native" || this.currentChild(s.owner, k.key)), el => el.on_click((_e, cx) => {
        const current = this.currentChild(s.owner, k.key);
        if (!current) return;
        if (current.kind === "native" && this.listed.has(current.address)) run("pane.focus", { terminal: current.address });
/* spider-look:b-navigation-child-notify */        else cx.spawn(async cx => { const pending = this.openChild(current); if (current.kind === "subagent" && current.action?.kind === "pane") cx.notify(); await pending; cx.notify(); });
      }))
      /* spider-look:thread-keylines */.children(this.keylines(s.lines, 26, { first: s.hasChildren ? 20 : 7 }))
      .when(s.hasChildren && s.open, el => el.children(this.keylines(["│"], 26, { x: 24 + s.lines.length * 26, start: 20 })))
/* spider-look:console-fold */      .when(s.hasChildren, el => el.child(div().id(`${k.kind === "console" ? "console" : "child"}-fold-${k.key}`).absolute().left(4 + s.lines.length * 26).size(11).flex_none().flex().items_center().justify_center().cursor_pointer().text_color(t.dim)
        .hover(el => el.text_color(t.foreground))
        .tooltip(s.open ? (k.kind === "console" ? "Hide commands" : "Hide children") : (k.kind === "console" ? "Show commands" : "Show children"))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          const folded = k.kind === "console" ? (this.expandedConsoles ??= new Set()) : this.folded;
          /* spider-look:a-agents-model-child-fold */const state = k.kind === "subagent" ? (this.expandedSubagents ??= new Set()) : folded;
          state.has(k.key) ? state.delete(k.key) : state.add(k.key);
          if (k.kind === "subagent") {
            while (state.size > 200) {
              const oldest = state.values().next().value;
              state.delete(oldest); this.spiderRecordSubagentExpansion(oldest);
            }
            this.spiderRecordSubagentExpansion(k.key);
            try { localStorage.setItem("spider.subagents.expanded", JSON.stringify([...state])); } catch {}
          }
          this.spiderPrepareTree(s.owner);
          if (this.spiderModel) this.spiderModel.inputKey = null;
          this.spiderRequestRefresh(); cx.notify();
        })
        .child(svg(`mods/spider-chrome/chevron-${s.open ? "down" : "right"}.svg`).size(11).flex_none())))
      .when(Boolean(pic), el => el.child(div().id(`thread-icon-${k.key}`).absolute().left(17 + s.lines.length * 26).size(14).flex_none().child(pic)))
      /* spider-look:a-agents-child-machine-name *//* spider-look:mono-child-name */.when(k.kind !== "console", el => el.child(div().flex_1().truncate().font_family(spiderProps().fonts?.paths ?? "CaskaydiaCove Nerd Font").text_color(on ? t.foreground : t.muted)/* spider-look:child-details */.child(italicName(SpiderItalicTextView, `child-${k.key}`, k.name || k.template || k.program?.name || k.address, on ? t.foreground : t.muted)).tooltip([k.description, k.outcome, k.retained ? "Saved output" : null, k.completeness === "unknown" ? "Output completeness unknown" : null, !k.action ? "No live endpoint" : null, k.originalAddress].filter(Boolean).join(" · "))))
      .when(k.kind === "console", el => el.tooltip("Console on " + (k.machine || (spiderProps().localMachineName ?? "(unknown machine)"))).accessibility_label("Console on " + (k.machine || (spiderProps().localMachineName ?? "(unknown machine)"))))
      /* spider-look:a-agents-child-machine *//* spider-look:b-navigation-child-viewer-status *//* spider-look:child-chip */.when(Boolean(this.spiderChildOpenLabel(k)), el => { const label = this.spiderChildOpenLabel(k); return el.child(div().id("child-open-" + k.key).min_w(0).max_w(140).truncate().text_size(10).text_color(label === "Opening" || label === "Open" ? t.dim : t.blocked).tooltip(label).accessibility_label(label).child(label)); }).when(Boolean(s.hiddenState), el => { const label = s.hiddenState === "blocked" ? "Needs attention" : "Active work"; return el.child(div().id("child-busy-" + k.key).tooltip(label).accessibility_label(label).child(this.status(t, { status: s.hiddenState }, true))); }).when(Boolean(k.machine) || k.kind === "console", el => el.child(div().id("child-machine:" + k.key).px(6).h(18).rounded(999).bg(t.hover).text_size(10).text_color(t.dim).flex().items_center().child(k.machine || (spiderProps().localMachineName ?? "(unknown machine)")))).when(k.kind === "console", el => el.child(div().flex_1())).child(this.status(t, { status: k.status === "error" ? "error" : st, address: k.address, outcome: /^(exit|signal) /.test(k.outcome ?? "") ? k.outcome : null }, compact));
  }

  // compact: a ! for blocked where a header already says "Needs you".
  status(t, a, compact = false) {
/* spider-look:deferred-chips */    const color = t[a.status] ?? t.dim;
/* spider-look:a-agents-unreachable-icon */    if (a.status === "unreachable") return div().size(12).mx(1).flex_none().font_family("CaskaydiaCove Nerd Font").text_size(12).line_height(1).text_color(t.dim).tooltip("Unreachable").accessibility_label("Unreachable").child("\uE3E3");
    const deferred = { waiting: "Waiting", queued: "Queued", paused: "Paused", disconnected: "Disconnected", cancelled: "Cancelled", unknown: "Unknown" }[a.status];
    if (deferred) return div().flex_none().px(8).h(18).rounded(999).bg(t.hover).text_size(10.5).text_color(t.muted).flex().items_center().child(deferred);
    if (a.status === "working") return /* spider-look:moon-working */div().size(12).mx(1).flex_none().font_family("CaskaydiaCove Nerd Font").text_size(12).line_height(1).text_color(t.working).frames(["\uE3E3", "\uE3E1", "\uE3DF", "\uE3DD", "\uE3DB", "\uE3D9", "\uE3D7", "\uE3D5", "\uE3D3", "\uE3D1", "\uE3CF", "\uE3CD", "\uE3CB", "\uE3C9"], 1000 / 14);
/* spider-look:style-2 */    /* spider-look:a-agents-model-status */const core = a.status === "blocked" ? (this.spiderModel ? this.spiderModel.terminalsByAddress.get(a.address) : (this.spiderRenderSnapshot?.terminals ?? terminals()).find((x) => x?.address === a.address)) : null;
    const coreState = core && (typeof core.status === "string" ? core.status : core.status?.state);
    if (a.status === "error" || coreState === "error") {
      const red = t.ansi1, label = a.outcome ?? (compact ? null : "Error");
      return h_flex().flex_none().gap(4).items_center().tooltip(a.outcome ?? "Failed")
        .when(Boolean(label), el => el.child(div().font_family(spiderProps().fonts?.paths ?? "CaskaydiaCove Nerd Font").text_size(10.5).text_color(red).child(label)))
        .child(svg("mods/spider-chrome/x.svg").size(12).mx(1).flex_none().text_color(red));
    }
    if (a.status === "done") return svg("mods/spider-chrome/check.svg").size(12).mx(1).flex_none().text_color(t.dim);
    if (a.status === "blocked" && compact) /* spider-look:style-4 */return div().size(14).flex_none().rounded(999).bg(t.blocked + "26").text_size(10.5).font_bold().text_color(t.blocked).flex().items_center().justify_center().child("!");
    if (a.status === "blocked") return div()/* spider-look:style-3 */.flex_none().px(8).h(18).rounded(999).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).flex().items_center().child("Needs you");
/* spider-look:moon-idle */    // Idle matches pi's dim new-moon glyph.
    if (a.status === "idle") return div().size(12).mx(1).flex_none().font_family("CaskaydiaCove Nerd Font").text_size(12).line_height(1).text_color(t.dim).child("\uE3E3");
    return div().size(7).mx(3).flex_none().rounded(0).bg(a.status === "done" ? color : t.dim + "00");
  }

/* spider-look:move-menu-render */  /* spider-look:a-agents-check-render */render(cx) {
    if (herdr.checking?.()) return v_flex().h(0);
    if (spiderProps().moveMenu) return renderMoveMenu(this, cx);
    if (!props()?.sortMenu) this.spiderRequestRefresh();
    const t = theme();
    if (props()?.sortMenu) return this.sortMenu(t);
/* spider-look:standalone-empty-state */    const collapsed = narrow();
    /* spider-look:b-move-sidebar-compact */const sidebarWidth = this.spiderMoveDisplays?.value() ? find(layout(), "sidebar")?.size?.px ?? Infinity : Infinity;
    if (collapsed) {
      const moves = this.spiderMoveDisplays?.value();
      return moves ? v_flex().min_w(0).children(Object.values(moves).map(move => renderMoveRow(move, t, true, sidebarWidth))) : v_flex().h(0);
    }
    if (!spiderProps().labelContract) return v_flex().w_full().p(12).gap(4)
      .child(div().text_size(13).text_color(t.foreground).child("Agents unavailable"))
      .child(div().text_size(11.5).text_color(t.muted).child("Open a configured workspace or run doctor."));
    /* spider-look:a-agents-model-loading */if (this.spiderModelEnabled && !this.spiderModel) {
      this.spiderRefreshTimer?.cancel?.();
      this.spiderBuildModel(cx, true);
    }
    const sort = sortOf();
/* spider-look:filter-replay */    /* spider-look:a-agents-model-snapshot */this.spiderRowDiagnostics = new Set(this.spiderModel?.diagnostics ?? []);
    const snapshot = this.spiderModel?.snapshot ?? agentRenderInputs({
      agents: this.spiderRows("agent", agents), terminals: this.spiderRows("terminal", terminals),
      spaces: this.spiderRows("space", spaces), panes: this.spiderRows("pane", panes),
      machines: this.spiderRows("machine", machines), feeds: this.spiderFeeds ?? [],
    }, kind => this.spiderRowDiagnostics.add(kind));
    /* spider-look:a-agents-list */let list = this.spiderModel?.list ?? filterTopLevelAgents(snapshot.agents, snapshot.terminals, spiderProps().labelContract);
    this.listed = new Map(list.map((a) => [a.address, a.status]));
/* spider-look:render-projection-begin */    const all = snapshot.terminals;
    this.spiderRenderSnapshot = snapshot;
    /* spider-look:a-agents-model-render-cache */this.spiderRenderRows = this.spiderModel?.rows ?? new Map();
    this.spiderRenderTrees = this.spiderModel?.trees ?? null;
    this.spiderRenderHidden = this.spiderModel?.hiddenFinished ?? null;
    this.spiderRenderTreeStates = this.spiderModel ? this.spiderTreeStates(this.spiderModel) : null;
    try {

    this.migratePins(all);
    /* spider-look:a-agents-live-focus */// The queued model can lag behind keyboard focus. Keep the agent block identity for children.
    const focus = focused(), shown = focus?.agent;
    const activePane = focus?.pane ?? (focus?.terminal && snapshot.panes.find(p => p.terminal === focus.terminal)?.pane);
    const now = Date.now();
    /* spider-look:a-agents-model-duration */this.track(list, now);
    this.hold(list);
    this.spiderDurationAtRender = this.spiderDurationKey(now);
    // A kept sub-agent (one with a pane) is in agents() too: where a tree shows
    // it, it gets no row of its own, unless it's pinned.
    /* spider-look:a-agents-nested-filter */const nested = new Set(collapsed ? [] : list.flatMap((a) => this.tree(all, a.address).flatMap(s => s.t ? [s.t.address] : [])));
    /* spider-look:b-move-sidebar-join */list = list.filter((a) => a.pinned || !nested.has(a.address));
    const moveViews = this.spiderMoveDisplays?.value();
    const parkedSessions = this.parkedSessions();
    const moveRows = moveViews ? selectMoveRows(list, parkedSessions, all, moveViews) : null;
    if (moveRows) list = moveRows.list;
    const parkedMove = target => moveViews && typeof target.sessionId === "string" && Object.hasOwn(moveViews, target.sessionId) ? moveViews[target.sessionId] : null;
    const tabCounts = new Map();
    for (const a of list) tabCounts.set(a.tab, (tabCounts.get(a.tab) ?? 0) + 1);
    const byPriority = sort.id === "priority";
    // A helper's done is its own row's news: it doesn't pull a working parent out of Working.
    const kidRank = (k) => { const s = kidStatus(k, this.listed); return RANK[s === "done" ? "idle" : s] ?? 0; };
    /* spider-look:a-agents-model-priority */const urgency = new Map(list.map((a) => [a.address, Math.max(this.rank(a), this.spiderModel?.stats.get(a.address)?.rank ?? Math.max(0, .../* spider-look:live-child-priority */this.projectChildren(all, a.address).filter((child) => !child.retained && !["unreachable", "unknown", "disconnected"].includes(child.status)).map((child) => kidRank(child))))]));
    const rankOf = (a) => urgency.get(a.address);
    if (byPriority) list = [...list].sort((x, y) => rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || y.seq - x.seq);
    const pinned = list.filter((a) => a.pinned);
    const rest = list.filter((a) => !a.pinned);
    list = [...pinned, ...rest];
/* spider-look:a-agents-order */ 

/* spider-look:grouped-tree */    const withKids = (a, i, groupLine = null) => {
      const subs = collapsed ? [] : this.spiderRows("projection", () => this.tree(all, a.address, groupLine ? [groupLine === "├" ? "│" : ""] : [])).map(s => ({ ...s, grouped: Boolean(groupLine) }));
      const r = this.spiderRows("agent", () => [row(a, i, subs, groupLine)])[0];
      if (!r) return [];
      if (this.folded.has(a.address)) return [r];
/* spider-look:finished-toggle-row *//* spider-look:a-agents-console-groups-rows */      return [r, ...subs.flatMap(s => this.spiderRows("child", () => [s.group ? this.consoleGroupRow(t, s) : this.subRow(t, s, shown, byPriority)])), ...this.spiderRows("finished", () => this.finishedToggle(t, a.address, groupLine))];
    };

    // The fold chevron; folded, the count too, colored by the most urgent one.
/* spider-look:fold-count-argument */    /* spider-look:a-agents-model-counts */const childCounts = addr => {
      const cached = this.spiderModel?.stats.get(addr);
      if (cached) return cached;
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
    /* spider-look:a-agents-names */const leads = leadPanes(snapshot.panes);
    const tabs = new Map(/* spider-look:render-tab-snapshot */snapshot.spaces.flatMap(s => s.tabs).map(tab => [tab.id, tab]));
    const labels = new Map(list.map(a => {
      const tab = tabs.get(a.tab);
      const many = tabCounts.get(a.tab) > 1;
      return [a.address, tab ? title(many ? { ...tab, named: false } : tab, many ? a : leads.get(a.tab)) : (a.title || a.program?.name || "")];
    }));
/* spider-look:agent-row-name */    /* spider-look:b-navigation-name */const sessionName = a => a.navigation?.name || (this.spiderModel ? this.spiderModel.sessionNames.get(a.address) : snapshot.feeds.find(feed => feed.owner?.terminal?.address === a.address && feed.owner?.name)?.owner.name);
    const label = a => sessionName(a) || labels.get(a.address);
/* spider-look:session-name-detail */    const detail = new Map(list.map(a => [a.address, /^\d+$/.test(label(a)) && !sessionName(a) && !(tabs.has(a.tab) && (tabCounts.get(a.tab) ?? 0) > 1) ? null : label(a)]));
    const seen = {};
    for (const a of list) { const k = `${a.space_name}\u0000${detail.get(a.address) ?? ""}`; seen[k] = (seen[k] ?? 0) + 1; }
    for (const a of list) {
      if (detail.get(a.address) == null && seen[`${a.space_name}\u0000`] > 1) detail.set(a.address, label(a));
    }

/* spider-look:agent-name-text */    const spaceIdentities = assignSpaceIdentities(snapshot.spaces);
    /* spider-look:a-agents-space-icon */const spaceIcons = shared("space.icons");
    const spaceIcon = (id, name) => svg(spaceIconPath(id, spaceIdentities, spaceIcons)).size(14).flex_none().text_color(t.muted).tooltip(name);
    const nameText = (name, idle, key) => div().min_w(0).max_w(200).truncate().font_family(spiderProps().fonts?.paths ?? "CaskaydiaCove Nerd Font").text_color(idle ? t.muted : t.foreground).child(italicName(SpiderItalicTextView, `agent-${key}`, name, idle ? t.muted : t.foreground));
    const row = (a, i, subs = [], groupLine = null) => {
/* spider-look:pi-agent-mark-colour */      const pic = icon(a.program, 14, (a.program?.key ?? a.program?.name)?.toLowerCase() === "pi" ? t.muted : t.foreground) ?? svg("mods/spider-chrome/terminal.svg").size(14).flex_none().text_color(t.muted);
      const more = detail.get(a.address);
      // An agent on another machine (`vps/t7`) says which.
      /* spider-look:a-agents-row-machine */// Remote session rows can lack a pane ID. Herdr names their terminals by alias, not core ID.
      const target = !a.pane && a.navigation?.sessionId ? snapshot.paneNavigation?.index.sources.get(a.navigation.sessionId)?.target : null;
      const mirrored = target?.alias && target.address === a.address ? `${target.alias}/${target.terminalId}` : null;
      const selected = activePane && a.pane ? a.pane === activePane : Boolean(focus?.terminal && (focus.terminal === a.address || focus.terminal === mirrored));
      if (a.focused !== selected) a = { ...a, focused: selected };
      /* spider-look:b-navigation-focus-authority */const remoteMachine = a.navigation ? a.navigation.machine : a.address.includes("/") ? a.address.split("/")[0] : null;
      /* spider-look:b-native-focus-fallback */const canFocus = () => a.navigation ? Boolean(a.navigation.action) : !this.spiderPaneIndex && Boolean(a.pane) && (!remoteMachine || !this.spiderConnections?.observed || (machineConnection(remoteMachine, this.spiderConnections?.snapshot ?? null) === "connected" && (this.spiderRenderSnapshot?.machines ?? machines()).find(item => item.name === remoteMachine)?.layout !== "unavailable"));
      const focusAvailable = canFocus();
      /* spider-look:b-move-sidebar-info */const move = moveRows?.byAddress.get(a.address);
      const machine = byMachine || move ? null : remoteMachine;
      if (collapsed) {
        return h_flex()
          .id(`ag-${a.address}`)
          .h(26)
          .mx(6)
          .px(2)
/* spider-look:sidebar-agent-compact-square */          .flex_none()
          .items_center()
          .gap(4)
          .when(a.focused, (el) => el.bg(t.selected))
          .hover((s) => s.bg(t.hover))
/* spider-look:move-session-rail-hook *//* spider-look:b-navigation-move-session-rail-hook */          .when(Boolean(a.navigation || a.pane), el => el.on_mouse_down("right", (_e, cx) => {
            cx.stop_propagation(); openOverlay({ mod: "spider-agents", kind: "popup", width: 280, height: 420, props: { ...spiderProps(), modId: "spider-agents", moveMenu: { kind: "pane", pane: a.pane, terminal: a.address, navigationId: a.navigation?.id } } });
          }))
        .when(Boolean(a.navigation?.presentationId || a.navigation?.kind === "agent" && a.navigation?.generation) && !a.navigation?.disabledReason, el => el.on_mouse_down("left", () => beginPresentationDrag(a.navigation, { shared, setShared })))/* spider-look:a-agents-rail-focus *//* spider-look:b-navigation-a-agents-rail-focus *//* spider-look:b-native-rail-focus */
          .when(focusAvailable, el => el.on_click(() => this.clickSidebarAgent(a, canFocus, all)))
          .when(!focusAvailable, el => el.tooltip(a.navigation?.disabledReason || (a.pane ? "Machine unavailable" : "No pane available")))
          .child(div().flex_1().min_w(0).whitespace_nowrap().text_right().text_color(a.focused ? t.foreground : t.muted).child(String(i + 1)))
          .child(h_flex().w(14).flex_none().items_center().justify_center().child(this.status(t, a, true)));
      }
      const when = this.since(a);
      const idle = a.status === "idle" && !a.focused;
      const isPinned = a.pinned;
/* spider-look:remove-row-pin */      const hasChildren = subs.length > 0 || (this.spiderHiddenFinished?.get(a.address) ?? 0) > 0;
      const { consoles: liveConsoles, bots: liveBotChildren } = this.folded.has(a.address) ? childCounts(a.address) : { consoles: [], bots: [] };
      // Under a space header the space goes without saying; an automatic tab number says nothing.
      // Without a space header above (priority, pinned) the row names its space.
      /* spider-look:a-agents-row-full */const full = byPriority || isPinned || byMachine;
      const name = full ? a.space_name || label(a) : more ?? (/^\d+$/.test(label(a)) ? a.program?.name || label(a) : label(a));
/* spider-look:fold-row-padding */      /* spider-look:b-move-sidebar-row-detail */const rowView = h_flex()
        .id(`ag-${a.address}`)
        .relative().pl(groupLine ? 66 : 40)
        .pr(8)
        .h(30)
        .flex_none()
/* spider-look:sidebar-agent-square */        .items_center()
        .gap(9)
/* spider-look:move-session-row-hook */        .when(a.focused, (el) => el.bg(t.selected))
/* spider-look:a-agents-row-focus-style */        .when(focusAvailable, el => el.cursor_pointer().hover((s) => s.bg(t.hover)))
/* spider-look:b-navigation-move-session-row-hook */        .when(Boolean(a.navigation || a.pane), el => el.on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation(); openOverlay({ mod: "spider-agents", kind: "popup", width: 280, height: 420, props: { ...spiderProps(), modId: "spider-agents", moveMenu: { kind: "pane", pane: a.pane, terminal: a.address, navigationId: a.navigation?.id } } });
        }))
        .when(Boolean(a.navigation?.presentationId || a.navigation?.kind === "agent" && a.navigation?.generation) && !a.navigation?.disabledReason, el => el.on_mouse_down("left", () => beginPresentationDrag(a.navigation, { shared, setShared })))
/* spider-look:remove-row-hover *//* spider-look:a-agents-row-focus *//* spider-look:b-navigation-a-agents-row-focus *//* spider-look:b-native-row-focus */
        .when(focusAvailable, el => el.on_click(() => this.clickSidebarAgent(a, canFocus, all)))
        .when(!focusAvailable, el => el.tooltip(a.navigation?.disabledReason || (a.pane ? "Machine unavailable" : "No pane available")))
/* spider-look:fold-and-pin-slots */        .when(Boolean(groupLine), el => el.children(this.keylines([groupLine], 30, { first: hasChildren ? 20 : 7 })))
        .when(hasChildren && !this.folded.has(a.address), el => el.children(this.keylines(["│"], 30, { x: groupLine ? 50 : 24, start: 22 })))
        .when(hasChildren, el => el.child(div().id(`fold-slot-${a.address}`).absolute().left(groupLine ? 30 : 4).size(11).flex_none()
          .child(div().id(`fold-left-${a.address}`).size(11).flex_none().flex().items_center().justify_center().text_color(t.dim).cursor_pointer()
            .hover(s => s.text_color(t.foreground)).tooltip(this.folded.has(a.address) ? "Show subagents" : "Hide subagents")
            .on_click((_e, cx) => { cx.stop_propagation(); this.folded.has(a.address) ? this.folded.delete(a.address) : this.folded.add(a.address); cx.notify(); })
            .child(svg(`mods/spider-chrome/chevron-${this.folded.has(a.address) ? "right" : "down"}.svg`).size(11)))))
        .child(div().id(`agent-pin-${a.address}`).absolute().left(groupLine ? 43 : 17).size(14).flex_none().flex().items_center().justify_center().rounded(4).cursor_pointer()
            .text_color(t.dim).hover(s => s.text_color(t.foreground)).tooltip(isPinned ? "Unpin" : "Pin to the top")
            /* spider-look:a-agents-model-hover */.on_hover((on, cx) => { const previous = this.iconHovered; if (on) this.iconHovered = a.address; else if (this.iconHovered === a.address) this.iconHovered = null; if (previous !== this.iconHovered) cx.notify(); })
            .on_click((_e, cx) => { cx.stop_propagation(); run("terminal.pin", { terminal: a.address, pinned: !isPinned }); this.iconHovered = null; cx.notify(); })
            .child(this.iconHovered === a.address ? svg(`mods/spider-chrome/${isPinned ? "pin-off" : "pin"}.svg`).size(13) : pic))
        .child(h_flex().flex_1().min_w(0).gap(5).items_center()
          /* spider-look:mono-agent-name *//* spider-look:a-agents-machine-name-only *//* The by-machine view names the agent alone; its space is in the space list. */.when(!(byMachine && more), el => el.child(full && more ? (spaceIdentities.has(a.space) ? spaceIcon(a.space, a.space_name) : div().min_w(0).max_w(120).truncate().font_family(spiderProps().fonts?.paths ?? "CaskaydiaCove Nerd Font").text_color(idle ? t.muted : t.foreground).child(italicName(SpiderItalicTextView, `agent-${a.address}`, name, idle ? t.muted : t.foreground))) : nameText(name, idle, a.address)))
          /* spider-look:priority-name-text */.when(full && Boolean(more), el => el.child(nameText(more, idle, `${a.address}-detail`))))
        /* spider-look:mono-machine *//* spider-look:a-agents-row-machine-once *//* A row under its space's heading leaves the machine to the heading's pill, unless the agent runs elsewhere. */.when(Boolean(machine) && (byPriority || a.pinned || spaces().find(space => space.id === a.space)?.machine !== machine), el => el.child(div().text_size(10).font_family(spiderProps().fonts?.paths ?? "CaskaydiaCove Nerd Font").text_color(t.dim).child(machine)))
/* spider-look:folded-count-only *//* spider-look:a-agents-console-pill */        .when(hasChildren && liveBotChildren.length > 0, el => el.child(fold(a, subs, liveBotChildren)))
        .when(liveConsoles.length > 0, el => el.child(h_flex().id(`console-count-${a.address}`).h(18).px(6).gap(4).flex_none().items_center().rounded(999).bg(t.hover).text_size(11).text_color(t.dim).cursor_pointer().tooltip(`${liveConsoles.length} console${liveConsoles.length === 1 ? "" : "s"}`).hover(s => s.bg(t.selected).text_color(t.foreground)).on_click((_e, cx) => { cx.stop_propagation(); this.folded.delete(a.address); this.expandedConsoleGroups.add(`console-group:${JSON.stringify([a.address, null])}`); this.spiderPrepareTree(a.address); cx.notify(); }).child(svg("mods/spider-chrome/terminal.svg").size(11).flex_none()).child(String(liveConsoles.length))))
/* spider-look:keep-elapsed-time */        /* spider-look:b-move-sidebar-status */.when(!move && Boolean(when), el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(now - when))))
        .child(move ? renderMoveStatus(move, t) : this.status(t, a, byPriority && !isPinned));
        return move ? withMoveDetail(rowView, move, t, sidebarWidth, groupLine ? 66 : 40) : rowView;
    };

    // Groups in list order: spaces (grouped) or priority sections. Agents of a
    // space are next to each other in agents(), so neighbours make a group.
    /* spider-look:a-agents-groups */const byMachine = sort.id === "machine";
    const connectionSnapshot = this.spiderConnections?.snapshot ?? null;
    const connectionFor = machine => machineConnection(machine, connectionSnapshot);
    const orderSnapshot = this.spiderConnections?.lastObserved ?? null;
    /* spider-look:b-move-sidebar-parked */const parked = moveRows?.parked ?? parkedSessions;
    const knownMachines = [...(spiderProps().machines ?? []), ...snapshot.machines, ...(this.spiderConnections?.machines ?? []), ...parked.map(target => ({ name: target.machine }))];
    const groups = byMachine ? groupAgentsByMachine(list, all, spiderProps().labelContract, knownMachines, this.spiderModel?.terminalsByAddress, spiderProps().localMachineName, machine => machineConnection(machine, orderSnapshot))
      : pinned.length ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }] : [];
    const groupsById = new Map(groups.map(group => [group.id, group]));
    if (!byMachine) for (const a of rest) {
      const r = rankOf(a) || RANK.idle;
      const id = byPriority ? `sec-${r}` : `sp-${a.space}`;
      let group = groupsById.get(id);
      if (!group) {
        group = { id, label: byPriority ? SECTION[r] : a.space_name || "", status: byPriority ? SECTION_STATUS[r] : null, members: [] };
        groupsById.set(id, group);
        groups.push(group);
      }
      group.members.push(a);
    }
    if (byMachine) for (const target of parked) {
      const group = groups.find(item => item.machine === target.machine);
      if (group) (group.parked ??= []).push(target);
    }
    if (!byMachine && !byPriority) for (const target of parked) {
      const id = "sp-" + (target.space ?? "");
      let group = groups.find(item => item.id === id);
      if (!group) { group = { id, label: snapshot.spaces.find(space => space.id === target.space)?.name ?? "Other", status: null, members: [] }; groups.push(group); }
      (group.parked ??= []).push(target);
    }

    if (!collapsed && !byMachine && !byPriority) for (const group of groups) {
      if (group.id !== "pinned") group.members = orderSpaceAgents(group.members, snapshot);
    }

    // A group header folds its members.
    setAgentOrder((!byPriority && !collapsed ? groups.flatMap(g => g.members) : list).map(a => a.address));
    /* spider-look:a-agents-heading */// The machine a space heading's space is on, from a live or parked session; none when the space is unknown.
    const spaceMachine = (id) => {
      const space = spaces().find(value => value.id === id);
      return space ? (typeof space.machine === "string" && space.machine ? space.machine : spiderProps().localMachineName ?? null) : null;
    };
    const header = (g) => {
      const headingSpace = g.members[0]?.space ?? g.parked?.[0]?.space;
      const foldedGroups = byMachine ? this.foldedMachines : this.folded;
      const open = !foldedGroups.has(g.id);
      const owners = new Set([...g.members.map(a => a.address), ...(g.parked ?? []).map(target => target.terminal).filter(Boolean)]);
      const childCountsByOwner = !byPriority && !open ? [...owners].map(owner => childCounts(owner)) : [];
      const memberStates = [...g.members.map(a => a.status), ...(g.parked ?? []).map(target => target.status)];
      const childStates = childCountsByOwner.flatMap(count => count.states);
      const urgent = states => states.reduce((m, state) => ((RANK[state] ?? 0) > (RANK[m] ?? 0) ? state : m), null);
      const top = urgent([...memberStates, ...childStates].map(state => state === "error" ? "blocked" : state)), childTop = urgent(childStates);
      const toggle = cx => { open ? foldedGroups.add(g.id) : foldedGroups.delete(g.id); cx.notify(); };
      const caret = () => div().id(`group-fold-${g.id}`).absolute().left(4).size(11).flex_none().flex().items_center().justify_center().text_color(t.dim)
        .hover(s => s.text_color(t.foreground)).tooltip(open ? "Hide agents" : "Show agents")
        .child(svg(`mods/spider-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none());
      if (byMachine) {
        const manager = this.spiderConnections;
        const machine = manager?.machines.find(item => item.name === g.machine);
        const repair = g.machine === null ? null : manager?.repair(g.machine);
        const rebuilt = machineRebuilt(machine ?? null) || machineRebuilt(repair?.machine ?? null);
        const state = connectionFor(g.machine);
        const color = state === "connected" ? t.ansi2 : t.dim;
        const machineId = g.machine === null ? "local" : "remote:" + encodeURIComponent(g.machine);
        const stateLabel = state === "needs-login" ? "needs login" : state;
        const counts = this.spiderModel ? [...owners].reduce((total, owner) => {
          const count = this.spiderModel.stats.get(owner)?.machine;
          if (count) { total.subagents += count.subagents; total.consoles += count.consoles; }
          return total;
        }, { subagents: 0, consoles: 0 }) : machineGroupCounts([...owners].flatMap(owner => this.projectChildren(all, owner)));
        const liveAgents = g.members.filter(a => a.status !== "unreachable").length + (g.parked ?? []).filter(target => target.status !== "unreachable" && !target.retained && target.action).length;
        return h_flex().id(g.id).relative().pl(40).pr(8).pt(8).h(30).flex_none().gap(6).items_center().text_size(11).font_medium().cursor_pointer()
          .hover(s => s.text_color(t.foreground)).tooltip(g.label + " · " + stateLabel)
          .on_click((_e, cx) => { open ? foldedGroups.add(g.id) : foldedGroups.delete(g.id); cx.notify(); })
          .child(caret()).when(open, el => el.children(this.keylines(["│"], 30, { start: 26 })))
          .child(svg("mods/spider-chrome/" + (g.machine === null ? "monitor" : "server") + ".svg").size(14).absolute().left(17).flex_none().text_color(t.dim))
          .child(div().truncate().text_color(t.dim).child(g.label))
          .when(!open && liveAgents > 0, el => el.child(h_flex().id("machine-agents-" + machineId).px(6).h(18).rounded(999).bg(t.hover).items_center().text_color(t[top] ?? t.dim).child(String(liveAgents))))
          .when(!open && counts.subagents > 0, el => el.child(h_flex().id("machine-subagents-" + machineId).px(6).h(18).gap(4).rounded(999).bg(t.hover).items_center().text_color(t[childTop] ?? t.dim)
            .child(svg("mods/spider-agents/bot.svg").size(11)).child(String(counts.subagents))))
          .when(!open && counts.consoles > 0, el => el.child(h_flex().id("machine-consoles-" + machineId).px(6).h(18).gap(4).rounded(999).bg(t.hover).items_center().text_color(t.dim)
            .child(svg("mods/spider-chrome/terminal.svg").size(11)).child(String(counts.consoles))))
          .child(div().flex_1())
          .when(!open && top && top !== "idle", el => el.child(this.status(t, { status: top }, true)))
          .when(rebuilt, el => el.child(div().id("machine-rebuilt-" + g.machine).text_color(t.dim).tooltip("This machine was rebuilt or replaced. Reconnect to its new core.").child("Rebuilt")))
          .when(Boolean(repair?.error), el => el.child(div().id("machine-error-" + g.machine).max_w(140).truncate().text_color(t.blocked).tooltip(repair.error).child(repair.error)))
          .when(g.machine !== null && state !== "connected" && state !== "needs-login" && (state === "disconnected" || rebuilt || repair) && Boolean(machine?.target), el => el.child(div().id("machine-reconnect-" + g.machine)
            .flex_none().px(5).rounded(4).text_color(repair?.error ? t.blocked : t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
            .tooltip(repair?.error || "Reconnect this machine")
            .on_click((_e, cx) => { cx.stop_propagation(); return cx.spawn(async cx => {
              if (machineConnection(g.machine, manager.snapshot) === "connected") return;
              const task = manager.reconnect(g.machine); cx.notify(); await task; cx.notify();
            }); }).child(repair?.busy ? "Connecting…" : "Reconnect")))
          .child(div().id("machine-dot-" + machineId).size(6).rounded(3).flex_none().bg(color).tooltip(state));
      }
      const bots = childCountsByOwner.flatMap(count => count.bots), consoles = childCountsByOwner.flatMap(count => count.consoles);
      const pill = (kind, count, icon, color = t.dim) => h_flex().id(`group-count-${kind}-${g.id}`).h(18).px(6).gap(4).flex_none().items_center().rounded(999).bg(t.hover).text_size(11).text_color(color).cursor_pointer()
        .tooltip(`${count} ${kind === "agents" ? (count === 1 ? "agent" : "agents") : kind === "subagents" ? (count === 1 ? "subagent" : "subagents") : (count === 1 ? "console" : "consoles")}`)
        .hover(s => s.bg(t.selected).text_color(t.foreground)).on_click((_e, cx) => { cx.stop_propagation(); toggle(cx); })
        .child(svg(icon).size(11).flex_none()).child(String(count));
      return h_flex().id(g.id).px(8).relative().when(!byPriority, el => el.pl(40).pr(8)).pt(8).h(30).flex_none().gap(6).items_center().text_size(11).font_medium().cursor_pointer()
        .hover(s => s.text_color(t.foreground))
        .on_click((_e, cx) => toggle(cx))
        .when(!byPriority, el => el.child(caret()))
        .when(!byPriority && open, el => el.children(this.keylines(["│"], 30, { start: 26 })))
        .when(!byPriority && g.id !== "pinned" && spaceIdentities.has(headingSpace), el => el.child(spaceIcon(headingSpace, g.label).absolute().left(17)))
        .child(div().truncate().text_color(t[g.status] ?? t.dim).child(!byPriority && g.id !== "pinned" ? italicName(SpiderItalicTextView, `space-group-${g.id}`, g.label, t[g.status] ?? t.dim) : g.label))
        .when(byPriority, el => el.child(div().text_color(t.dim).child(String(g.members.length))))
        .child(div().flex_1())
        .when(!open && !byPriority, el => el
          .when(g.members.length > 0, el => el.child(pill("agents", g.members.length, "mods/spider-tabs/spider.svg", t[top] ?? t.dim)))
          .when(bots.length > 0, el => el.child(pill("subagents", bots.length, `mods/${spiderProps().modId ?? "spider-agents"}/bot.svg`, t[childTop] ?? t.dim)))
          .when(consoles.length > 0, el => el.child(pill("consoles", consoles.length, "mods/spider-chrome/terminal.svg")))
          .when(top && top !== "idle", el => el.child(this.status(t, { status: top }, true))))
        .when(!byPriority && g.id !== "pinned" && Boolean(spaceMachine(headingSpace)), el => el.child(div().id(`space-machine-${g.id}`).flex_none().max_w(120).truncate().ml(6).px(8).h(18).flex().items_center().rounded(0).bg("#ffffff14")
          .font_family(spiderProps().fonts?.paths ?? "CaskaydiaCove Nerd Font").text_size(11).font_normal().text_color(t.muted ?? t.dim).child(spaceMachine(headingSpace))))
        .when(!open && byPriority, el => el.child(svg("mods/spider-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim)));
    };
    const machineGuidance = g => {
      if (g.machine === null || connectionFor(g.machine) !== "needs-login") return [];
      const name = /^[A-Za-z0-9._-]+$/.test(g.machine) ? g.machine : "'" + g.machine.replaceAll("'", "'\"'\"'") + "'";
      const login = "hc machine login " + name;
      const selectable = Boolean(this.spiderClipboardUnavailable);
      const escaped = login.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
      const command = selectable
        ? TextView.html("machine-login-text-" + g.machine, escaped).selectable(true).flex_1().min_w(0).text_size(11).text_color(t.muted).tooltip(login)
        : div().id("machine-login-text-" + g.machine).flex_1().min_w(0).truncate().tooltip(login).text_size(11).text_color(t.muted).child(login);
      return [v_flex().id("machine-login-" + g.machine).px(8).pb(6).gap(3).flex_none()
        .child(div().text_size(11).text_color(t.blocked).child("needs a login: run"))
        .child(h_flex().gap(5).items_center().child(command)
          .child(div().id("machine-login-copy-" + g.machine).flex_none().px(5).py(2).rounded(4).text_size(11).text_color(t.foreground).bg(t.raised).cursor_pointer().hover(s => s.bg(t.hover))
            .on_click((_e, cx) => {
              cx.stop_propagation();
              try { if (typeof cx.write_to_clipboard !== "function") throw new Error("clipboard unavailable"); cx.write_to_clipboard(login); this.copiedLogin = login; this.spiderClipboardUnavailable = false; }
              catch { this.spiderClipboardUnavailable = true; }
              cx.notify();
            }).child(this.copiedLogin === login ? "Copied" : "Copy")))
        .when(selectable, el => el.child(div().text_size(11).text_color(t.dim).child("Copy isn't available in this Herdr version")))];
    };
    /* spider-look:a-agents-rows *//* spider-look:b-move-sidebar-parked-info */const parkedRow = (target, groupLine = null, hasChildren = false) => {
      const move = parkedMove(target);
      const id = encodeURIComponent(target.sessionId);
      const activate = (_event, cx) => { cx.stop_propagation(); run((spiderProps().modId ?? "spider-agents") + ".activate-session:" + id); };
      /* spider-look:b-move-sidebar-parked-detail */const rowView = h_flex().id("parked-session:" + id).relative().pl(groupLine ? 66 : 40).pr(8).h(30).flex_none().gap(9).items_center()
        .when(Boolean(groupLine), el => el.children(this.keylines([groupLine], 30, { first: hasChildren ? 20 : 7 })))
        .when(Boolean(target.action), el => el.cursor_pointer().hover(s => s.bg(t.hover)).tab_index(0).on_click(activate)
          .on_key_down((event, cx) => { const key = event?.keystroke?.key ?? event?.key; if (key === "enter" || key === "space") activate(event, cx); }))
        .when(hasChildren, el => el.child(div().id("fold-left-" + target.terminal).absolute().left(groupLine ? 30 : 4).size(11).flex_none().flex().items_center().justify_center().text_color(t.dim).cursor_pointer()
          .tooltip(this.folded.has(target.terminal) ? "Show subagents" : "Hide subagents")
          .on_click((_event, cx) => { cx.stop_propagation(); this.folded.has(target.terminal) ? this.folded.delete(target.terminal) : this.folded.add(target.terminal); cx.notify(); })
          .child(svg("mods/spider-chrome/chevron-" + (this.folded.has(target.terminal) ? "right" : "down") + ".svg").size(11))))
        .child(div().flex_1().min_w(0).truncate().text_color(target.action ? t.foreground : t.dim).child(italicName(SpiderItalicTextView, `parked-${id}`, target.name, target.action ? t.foreground : t.dim)))
        /* spider-look:b-move-sidebar-parked-labels */.when(!move, el => el.child(div().id("parked-label:" + id).px(6).h(18).flex_none().rounded(999).bg(t.hover).text_size(10).text_color(t.dim).flex().items_center().child("Parked"))
          .child(div().id("parked-machine:" + id).px(6).h(18).max_w(80).flex_none().text_size(10).rounded(999).bg(t.hover).text_size(10).text_color(t.dim).flex().items_center().truncate().child(target.machine ?? spiderProps().localMachineName ?? "(unknown machine)")))
        .child(move ? renderMoveStatus(move, t) : this.status(t, { status: target.status, address: target.terminal }, false));
        return move ? withMoveDetail(rowView, move, t, sidebarWidth, groupLine ? 66 : 40) : rowView;
    };
    const withParked = (target, groupLine = null) => {
      const subs = target.terminal ? this.spiderRows("projection", () => this.tree(all, target.terminal, groupLine ? [groupLine === "├" ? "│" : ""] : [])) : [];
      const hasChildren = subs.length > 0 || (this.spiderHiddenFinished?.get(target.terminal) ?? 0) > 0;
      const row = this.spiderRows("agent", () => [parkedRow(target, groupLine, hasChildren)])[0];
      if (!row) return [];
      if (!target.terminal || this.folded.has(target.terminal)) return [row];
      return [row, ...subs.flatMap(s => this.spiderRows("child", () => [s.group ? this.consoleGroupRow(t, s) : this.subRow(t, s, shown, byPriority)])), ...this.spiderRows("finished", () => this.finishedToggle(t, target.terminal, groupLine))];
    };
    const groupRows = g => {
      const targets = g.parked ?? [], total = g.members.length + targets.length;
      const foldedGroups = byMachine ? this.foldedMachines : this.folded;
      return [...this.spiderRows("group", () => [header(g)]), ...this.spiderRows("group", () => byMachine ? machineGuidance(g) : []), /* spider-look:b-move-sidebar-folded */...(foldedGroups.has(g.id) ? [
        ...g.members.filter(a => moveRows?.byAddress.has(a.address)).map((a, i) => row(a, i)),
        ...targets.filter(parkedMove).map(target => parkedRow(target)),
      ] : [
        ...g.members.flatMap((a, i) => withKids(a, i, i === total - 1 ? "└" : "├")),
        ...targets.flatMap((target, i) => withParked(target, g.members.length + i === total - 1 ? "└" : "├")),
      ])];
    };
    const rows = collapsed
      /* spider-look:collapsed-tree */? list.flatMap((a, i) => withKids(a, i))
      /* spider-look:one-list */: byPriority ? [...list.flatMap((a, i) => withKids(a, i)), ...parked.flatMap(target => withParked(target))]
      : groups.flatMap(groupRows);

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
                .child(svg(`mods/spider-chrome/${sort.icon}.svg`).size(14)),
            ),
        ),
      )
      /* spider-look:a-agents-empty */.when(/* spider-look:b-move-sidebar-empty */list.length === 0 && parked.length === 0 && !moveRows?.missing.length && !collapsed, (el) =>
        el.child(div().px(12).text_size(12).text_color(t.dim).child("No agent status yet. Agents show up here when they report their status. Older versions and agents inside tmux may not.")),
      )
      /* spider-look:feed-diagnostic */.when(Boolean(this.spiderFeedError) && !collapsed, el => el.child(div().px(12).text_size(11).text_color(t.dim).child(this.spiderFeedError)))
      .when(this.spiderRowDiagnostics.size > 0 && !collapsed, el => el.child(div().px(12).text_size(11).text_color(t.dim)
        .child(`Some agent rows unavailable (${[...this.spiderRowDiagnostics].sort().join(", ")})`)))
      .child(v_flex().relative().flex_1().min_h(0).w_full()
        .when(this.spiderRowDiagnostics.size > 0 && !collapsed, el => el.child(div().px(12).text_size(11).text_color(t.dim)
        .child(`Some agent rows unavailable (${[...this.spiderRowDiagnostics].sort().join(", ")})`)))
      .child(v_flex().id("ag-list").size_full()/* spider-look:b-move-sidebar-gap */.overflow_y_scroll().children(moveRows?.missing.map(move => renderMoveRow(move, t, false, sidebarWidth)) ?? []).children(rows))
        .child(Scrollbar.vertical("ag-list").absolute().inset_0().mode("scrolling")))
/* spider-look:render-projection-end */;
    } finally { /* spider-look:a-agents-model-render-end */this.spiderRenderRows = null; this.spiderRenderSnapshot = null; this.spiderRenderTrees = null; this.spiderRenderHidden = null; this.spiderRenderTreeStates = null; }
  }
}
