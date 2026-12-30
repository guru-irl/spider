import { TextView as SpiderItalicTextView } from "gpui-base";
import { italicName } from "./shared/italic.js";
/* spider-look:b-navigation-drop-import */import { View, div, svg, image } from "gpui-kit";
import { dropPresentation } from "./presentation-move.js";
import { requestPaneService } from "./shared/feed.js";
import * as presentationHost from "herdr";
import { h_flex, ScrollHandle } from "gpui-base";
/* spider-look:tab-autohide-imports */import { spaces, panes, run, openOverlay, theme, window, layout, settings, props } from "herdr";
import { initTabAutoHide, renderTabAutoHide, closeTabAutoHide, TAB_BAR_HEIGHT } from "./autohide.js";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// Same as the agents mod: drops a status glyph, keeps a leading bracket or quote.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

// A tab Herdr named (unnamed, or after its program) follows its agent's live
// title, as the agents list does; a name the person gave stays.
function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

export default class Tabs extends View {
/* spider-look:tab-autohide-init */  init(_props, cx) {
    this.pressed = null;
    if (cx && props()?.autoHideTabs === true) initTabAutoHide(this, cx);
    this.scroll = ScrollHandle.new();
    try { this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}"); } catch { this.panels = {}; }
    if (!this.panels || typeof this.panels !== "object" || Array.isArray(this.panels)) this.panels = {};
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
  }

  // One tab per wheel notch. A touchpad or smooth-scrolling mouse sends many
  // small events per gesture: a short swipe or one smoothed notch (about
  // 25 px) switches one tab, a longer swipe keeps going a tab per 60 px, at
  // most one every 100 ms so each shows.
  wheel(e) {
    if (e.delta_lines) {
      if (e.delta_lines.y) run(e.delta_lines.y > 0 ? "tab.prev" : "tab.next");
      return;
    }
    const s = this.swipe, now = Date.now();
    // Phases often arrive only as moves (a macOS touchpad included): a pause
    // or a turn starts a new gesture.
    if (e.touch_phase === "started" || now - s.at > 250 || e.delta.y * s.acc < 0) Object.assign(s, { acc: 0, steps: 0 });
    s.at = now;
    s.acc += e.delta.y;
    const need = s.steps ? 60 : 20;
    if (Math.abs(s.acc) < need || now - s.last < 100) return;
    s.acc -= Math.sign(s.acc) * need;
    s.steps++;
    s.last = now;
    run(e.delta.y > 0 ? "tab.prev" : "tab.next");
  }

  // The side panel is remembered per space: switching shows that space's choice
  // (closed if it never had one), and opening or closing it records it.
  syncPanel(space, panel, body, enabled) {
    if (!space || !panel) return;
    const now = panel.hidden ? null : body?.active ?? null;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id; this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        const stored = this.panels[space.id] ?? null, want = enabled.includes(stored) ? stored : null;
        if (want !== now) {
          this.pending = { want, until: Date.now() + 1000 };
          if (want) { run("layout.select", { stack: "panel-body", child: want }); run("layout.show", { id: "panel" }); }
          else run("layout.hide", { id: "panel" });
          return;
        }
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.pending) {
      if (this.pending.want !== now && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === now) return;
    this.panels[space.id] = now;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

/* spider-look:tab-autohide-render */  close() { closeTabAutoHide(this); }

  render(cx) {
    const t = theme();
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const stop = (_e, cx) => cx.stop_propagation();
/* spider-look:tab-button-size */    const button = (id, label, action, size = TAB_BAR_HEIGHT, fill = t.hover) => div().id(id).size(size).flex_none().flex().items_center().justify_center().text_color(t.dim).hover(s => s.bg(fill).text_color(t.foreground))
      .on_mouse_down("left", stop).on_click(action).child(label);
    const item = (c, i) => {
      const lead = panes().find(p => p.tab === c.id && p.program?.agent) ?? panes().find(p => p.tab === c.id);
      const program = lead?.program;
      const name = label(c, lead);
/* spider-look:tab-autohide-pill */      const hovered = this.hoveredTab === c.id;
      const tab = h_flex().id(`tab-${c.id}`).h(20).px(10).gap(6).rounded(0).items_center().flex_none().text_size(12)
        // A rename or status dot on this or an earlier tab can push the active one out.
        .when(i <= active, el => el.on_size_change((_size, cx) => { this.scroll.scroll_to_item(active); cx.notify(); }))
/* spider-look:tab-chip-fill */        .bg(c.active ? "#ffffff1f" : "#ffffff0d").text_color(c.active ? t.foreground : t.muted)
        .when(!c.active, el => el.hover(s => s.bg("#ffffff17")))
        .on_hover((inside, cx) => {
          if (inside) this.hoveredTab = c.id;
          else if (this.hoveredTab === c.id) this.hoveredTab = undefined;
          else return;
          cx.notify();
        })
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); /* spider-look:tab-autohide-rename */this.pressed = i; this.tabAuto?.hold(); if (e.click_count === 2) { if (this.tabAuto) this.tabAuto.renameTab(c, cx); else run("tab.rename", { id: c.id }); } })
        /* spider-look:b-navigation-drop */.on_mouse_up("left", (_event, cx) => {
          if (presentationHost.shared("spider.presentation-drag") && this.pressed === null) {
            this.pressed = null; cx.stop_propagation();
            cx.spawn(async cx => {
              try { await dropPresentation({ space: space.id, tab: c.id }, { shared: presentationHost.shared, setShared: presentationHost.setShared,
                pane: body => requestPaneService(props() ?? {}, presentationHost.exec, body) }); }
              catch (error) { presentationHost.notify({ title: String(error?.message ?? "Move failed"), level: "warning" }); }
              cx.notify();
            }); return;
          }
          if (presentationHost.shared("spider.presentation-drag")) presentationHost.setShared("spider.presentation-drag", null);
          const from = this.pressed; this.pressed = null;
          if (from !== null && from !== i) run("tab.move", { id: shown[from].id, index: space.tabs.findIndex(x => x.id === c.id) + 1 });
/* spider-look:tab-autohide-release */          else if (from !== null) run("tab.select", { id: c.id });
          this.tabAuto?.release();
        })
        .on_mouse_down("right", (_e, cx) => { /* spider-look:tab-autohide-context */cx.stop_propagation(); if (this.tabAuto) this.tabAuto.context(c, space, cx); else openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
/* spider-look:tab-label-only */        .child(div().max_w(170).truncate().child(program?.agent || name === space?.name ? italicName(SpiderItalicTextView, `tab-${c.id}`, name, c.active ? t.foreground : t.muted) : name).when(c.zoomed, el => el.child(" Z")))
/* spider-look:tab-status-slot */        .child(div().size(12).flex_none().flex().items_center().justify_center()
          .when(hovered, el => el.child(div().id(`close-${c.id}`).text_color(t.dim)
            .on_mouse_down("left", stop)
            .on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); })
            .child(svg("mods/spider-chrome/x.svg").size(12))))
          .when(!hovered && c.status === "working", el => el.child(div().size(12).flex_none().font_family("CaskaydiaCove Nerd Font").text_size(12).line_height(1).text_color(t.working).frames(["\uE3E3", "\uE3E1", "\uE3DF", "\uE3DD", "\uE3DB", "\uE3D9", "\uE3D7", "\uE3D5", "\uE3D3", "\uE3D1", "\uE3CF", "\uE3CD", "\uE3CB", "\uE3C9"], 1000 / 14)))
          .when(!hovered && (c.status === "blocked" || c.status === "done"), el => el.child(div().size(6).rounded(3).bg(t[c.status]))));
      return this.tabAuto ? this.tabAuto.wrapTab(c, tab) : tab;
    };
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
/* spider-look:tab-no-gutter */      ? Math.max(0, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 0;
    const panel = find(root, "panel"), body = find(root, "panel-body");
/* spider-look:tab-dock-restore */    this.syncPanel(space, panel, body, ["reports", "spider", ...(body?.children ?? []).map(child => child.id).filter(id => typeof id === "string" && id.startsWith("ext-"))]);
    const add = button("tab-new", "+", (_e, cx) => /* spider-look:b-tabs-plus-entry */this.tabAuto && spaces().some(s => s.active && s.machine === null) ? this.tabAuto.newMenu(cx) : openOverlay({ mod: "spider-new-menu", kind: "popup", width: 250, height: 512 }), 20, "#ffffff17").rounded(4).tooltip("New tab");
/* spider-look:tab-autohide-row */    const row = h_flex().size_full().min_w(0).pl(lightsPadding).items_center()
      /* spider-look:tab-autohide-bar-release */.on_mouse_up("left", () => { this.pressed = null; this.tabAuto?.release(); })
      .on_scroll_wheel(e => this.wheel(e))
      .child(h_flex().id("tab-scroll").flex_1().min_w(0)/* spider-look:tab-chip-gap */.h_full().items_center().gap(4).overflow_x_scrollbar().track_scroll(this.scroll)
        .on_size_change((_size, cx) => { if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } })
        /* spider-look:tab-autohide-new-menu */.children([...shown.map(item), this.tabAuto ? this.tabAuto.wrapNew(add) : add]))
/* spider-look:tab-controls-only */      .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/tabs/win-min.svg").size(16) : "−", () => run("window.minimize")))
        .child(button("maximize", w.platform === "windows" ? svg(`mods/tabs/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize")))
        .child(button("close-window", w.platform === "windows" ? svg("mods/tabs/win-close.svg").size(16) : svg("mods/spider-chrome/x.svg").size(13), /* spider-look:tab-autohide-popup */() => run("window.close"))));
    const autoHideBlock = this.tabAuto && props()?.autoHideTabsBlock;
    return this.tabAuto ? renderTabAutoHide(this, row, autoHideBlock ? find(root, autoHideBlock) : null) : row;
  }
}
