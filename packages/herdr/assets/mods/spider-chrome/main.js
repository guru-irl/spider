import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, run, props, window, shared, setShared, updates, layout } from "herdr";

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
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : /* spider-look:brand-rail-width */44 });
}

/* spider-look:square-sidebar-chrome */export default class WorkspaceChrome extends View {
  button(id, icon, action) {
    const t = theme();
    return div().id(id).size(26).flex_none().flex().items_center().justify_center().text_color(t.muted)
      .hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action).child(icon);
  }
  render() {
    const t = theme();
    const collapsed = narrow();
    if (props()?.footer) {
      const { app, mode } = updates();
      return v_flex().size_full().bg(t.chrome).border_t(1).border_color("#58585b").text_size(13)
        .child(h_flex().id("settings").relative().w_full().flex_1().min_h(0).items_center().text_color(t.muted)
          .hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().tooltip("Settings").accessibility_label("Settings")
          .on_click(() => run("app.settings"))
          .child(h_flex().w(44).flex_none().items_center().justify_center().child(svg("mods/spider-chrome/settings.svg").size(14)))
          .when(!collapsed, el => el.child("Settings"))
          .when(Boolean(app.ready || (app.available && !(mode === "auto" && app.downloading))), el => el.child(div().size(6).flex_none().rounded_full().bg(t.accent)
            .when(collapsed, dot => dot.absolute().right(4).top(4)).when(!collapsed, dot => dot.ml(9)))));
    }
    const mark = image(`mods/spider-chrome/spider-mark${[1, 3, 5].reduce((luma, i, channel) => luma + [0.2126, 0.7152, 0.0722][channel] * parseInt(t.background?.slice(i, i + 2), 16), 0) > 127.5 ? "-light" : ""}.svg`).size(20);
    const slot = h_flex().w(44).h_full().flex_none().items_center().justify_center().child(mark);
    return h_flex().size_full().bg(t.chrome).items_center()
      .when(collapsed, el => el.child(this.button("sidebar-toggle", slot, toggleSidebar)
        .w(44).h_full().tooltip("Expand sidebar").accessibility_label("Expand sidebar")))
      .when(!collapsed, el => el.pr(10).child(slot)
        .child(h_flex().flex_1().min_w(0).child(svg("mods/spider-chrome/spider-wordmark.svg").w(46).h(20).text_color(t.foreground)))
        .child(this.button("search", svg("mods/spider-chrome/search.svg").size(15), () => run("mod.open", { name: "picker" })).tooltip("Search"))
        .child(this.button("sidebar-toggle", svg("mods/spider-chrome/sidebar.svg").size(15), toggleSidebar).tooltip("Collapse sidebar")));
  }
}
