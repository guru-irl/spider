import { TextView as SpiderItalicTextView } from "gpui-base";
import { italicName } from "./shared/italic.js";
// A pane's header, for layouts that frame their panes:
//   { "tab": "active", "pane": { "header": { "content": { "mod": "pane" } } } }
// Shows the program's icon (the app's program table), the agent's name or
// the terminal's title, the folder, and the agent's status; buttons split, zoom and close
// this pane. Props from the app: { pane, terminal }. Click: focus the pane.

/* spider-look:move-pane-import *//* spider-look:a-pane-imports */import { openOverlay } from "herdr";
import * as herdrApi from "herdr";
import { parkFocusedTerminal } from "./park.js";
import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
/* spider-look:style-4 */import { panes, props, run, theme, home, layout, terminals, nextCommand } from "herdr";
/* spider-look:b-pane-machine-import */import { cleanDisplayName, middlePath } from "./shared/feed.js";
import { panePresentation, paneTargetFacts, resolvePaneHeaderFacts, renderMachinePill, initPaneHeaderProjection, closePaneHeaderProjection } from "./machine.js";
/* spider-look:b-pane-action-import */import { identityPill } from "./shared/look.js";
import { capturePaneAction, handlePaneCommand, paneActionPorts } from "./actions.js";

// Match the first visible tab frame, including the active child of a stack.
function paneFrame(node) {
  if (!node || node.hidden) return null;
  if (node.content?.tab && node.content.pane) return node.content.pane;
  let children = node.children ?? [];
  if (node.type === "stack") {
    const visible = children.filter(child => !child.hidden);
    children = [visible.find(child => child.id === node.active) ?? visible[0]];
  }
  for (const child of children) {
    const frame = paneFrame(child);
    if (frame) return frame;
  }
  return null;
}

/* spider-look:spider-pane-icon */function icon(p, size, color, kind) {
  const fixed = kind === "subagent-viewer" ? "mods/spider-agents/bot.svg" : ["remote-console", "remote-observer"].includes(kind) ? "mods/workspace-chrome/terminal.svg" : null;
  if (fixed) return svg(fixed).size(size).flex_none().text_color(color);
  if ((p?.key ?? p?.name)?.toLowerCase() === "pi") return svg("mods/spider-tabs/spider.svg").size(size).flex_none().text_color(color);
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

/* spider-look:pi-session-title */function piSessionName(title) {
  return /^\u03c0 - (.+) - [^/]*$/.exec(title ?? "")?.[1] ?? null;
}

function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

export default class Pane extends View {
/* spider-look:controlled-session-close */  init(_props, cx) {
/* spider-look:b-pane-machine-init */    this.hovered = false;
    initPaneHeaderProjection(this, cx, herdrApi);
    cx?.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        const p = this.me();
        /* spider-look:b-pane-action-loop *//* spider-look:a-pane-park */if (command.startsWith("confirm-")) { void this.executePaneAction(command); cx.notify(); }
          else if ((command === "close" || command === "park") && p?.focused) { void this.executePaneAction(command); cx.notify(); }
      }
    });
  }

/* spider-look:b-pane-captured-action */  executePaneAction(command) {
    const p = this.me();
    const context = p ? capturePaneAction(herdrApi, p.pane, this.machineSnapshot ?? null) : null;
    const actionPorts = paneActionPorts(herdrApi, captured => this.closePane({ pane: captured.pane.pane }), captured => {
      const contract = props()?.labelContract;
      if (contract) parkFocusedTerminal({ pane: captured.pane.pane, terminal: captured.header.address }, herdrApi.terminals(), contract, run, title => herdrApi.notify({ title, level: "warning" }));
    });
    return handlePaneCommand(command, context, actionPorts);
  }

  closePane(args) {
    const p = this.me();
    const kind = props()?.labelContract?.labels?.kind ?? "spider.kind";
    const session = p?.terminal && (p.app === "pi" || p.program?.key === "pi" || terminals().find(t => t.address === p.terminal)?.labels?.[kind] === "session");
    if (!session) { run("pane.close", args); return; }
    openOverlay({ mod: "confirm", kind: "dialog", width: 420, height: 190, props: {
      title: "Close this session?", detail: "This ends the pi session. Its subagents keep running. Resume the same session to reconnect.",
      command: { name: "pane.close", args }
    } });
  }

/* spider-look:b-pane-machine-close */  close() { closePaneHeaderProjection(this); }

  me() {
    return panes().find((p) => p.pane === props()?.pane);
  }

  button(t, id, icon, command, args) {
    return div()
      .id(id)
      .p(3)
      .rounded(0)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => {
        cx.stop_propagation();
/* spider-look:b-pane-close-button *//* spider-look:confirm-session-close */        if (command === "pane.close") { void this.executePaneAction("close"); }
        else run(command, args);
      })
      .child(svg(`mods/pane/${icon}.svg`).size(14));
  }

  render(cx) {
    const t = theme();
    const p = this.me();
    if (!p) return div();
/* spider-look:b-pane-target-projection */    const spiderTerminals = terminals();
    const proxyLabels = spiderTerminals.find((x) => x.address === p.terminal)?.labels ?? {};
    const headerFacts = { address: p.terminal ?? null, programIsAgent: Boolean(p.program?.agent || p.app), nativeTitle: p.title ?? "", nativeStatus: p.status ?? null, nativeCwd: p.cwd ?? null, labels: proxyLabels };
    const snapshot = this.machineSnapshot ?? { presentations: [], targetFacts: {} };
    const binding = panePresentation(headerFacts, snapshot.presentations);
    const targetFacts = paneTargetFacts(headerFacts, snapshot.presentations, snapshot.targetFacts);
    const projected = resolvePaneHeaderFacts(headerFacts, snapshot.presentations, snapshot.targetFacts, props()?.localMachineName);
    const isProxy = proxyLabels["spider.kind"] === "pane-proxy" || proxyLabels["spider.kind"] === "roam-proxy" || Boolean(proxyLabels["spider.target-core"] || proxyLabels["spider.target-terminal"]) || snapshot.presentations.some(row => row.mode === "proxy" && row.proxy === p.terminal && p.terminal);
    const name = isProxy ? projected.name : cleanDisplayName(p.name || ((p.program?.agent || p.program?.shell) && p.program.name) || p.title || p.program?.name || "shell");
/* spider-look:spider-header-facts */    const spiderLabels = props()?.labelContract?.labels ?? {};
    const own = isProxy ? { ...targetFacts?.identityLabels, ...targetFacts?.terminal?.labels } : proxyLabels;
    const spiderOwnerAlias = isProxy ? binding?.target.alias : null;
    const spiderKind = own[spiderLabels.kind ?? "spider.kind"];
    const spiderRow = ["subagent-viewer", "remote-observer", "remote-console"].includes(spiderKind);
    const spiderParent = spiderRow ? own[spiderLabels.parentName ?? "spider.parent-name"] ?? null : null;
    // hc only takes slug names; the readable name rides on a display-only label.
    const spiderDisplay = own[spiderLabels.displayName ?? "spider.display-name"];
    const spiderName = spiderDisplay ? spiderDisplay : spiderRow ? (name.replace(/(?:\s*\u00b7\s*)?\b(?:viewer|observer|console)\b(?:\s*\u00b7\s*)?/gi, " ").trim() || name) : name;
    const mono = props()?.pathFont ?? "CaskaydiaCove Nerd Font";
/* spider-look:b-pane-session-name */    const sessionName = spiderRow ? null : isProxy ? (binding?.role === "agent" ? projected.name : null) : piSessionName(cleanDisplayName(p.title ?? ""));
    const pillName = sessionName ?? (spiderKind === "subagent-viewer" ? spiderName : null);
    const paneIsPi = !spiderRow && (isProxy ? targetFacts?.app?.toLowerCase() === "pi" || Boolean(piSessionName(targetFacts?.title))
      : p.app?.toLowerCase() === "pi" || (p.program?.key ?? p.program?.name)?.toLowerCase() === "pi" || Boolean(piSessionName(p.title)));
    const sessionId = own[spiderLabels.session ?? "spider.session"];
    const namePill = pillName ? identityPill(pillName, t, paneIsPi ? { labels: own, sessionId } : undefined) : null;
    const ownerTerminal = own[spiderLabels.ownerTerminal ?? "spider.owner-terminal"];
    const ownerCore = own[spiderLabels.ownerCore ?? "spider.owner-core"];
    const parentAddress = ownerTerminal?.split("/").at(-1);
    const parent = spiderKind === "subagent-viewer" && spiderParent && parentAddress && sessionId
      ? spiderTerminals.find(x => x.address === (spiderOwnerAlias ? spiderOwnerAlias + "/" + parentAddress : ownerTerminal)
        || ownerCore && x.address === ownerCore + "/" + parentAddress) : null;
    const parentPill = spiderParent ? identityPill(spiderParent, t, spiderKind === "subagent-viewer" ? { labels: parent?.labels, sessionId } : undefined) : null;
/* spider-look:b-pane-target-icon */    const pic = icon(isProxy && targetFacts?.app === "pi" ? { key: "pi" } : p.program, 14, t.dim, spiderKind);
/* spider-look:style-5 */    const core = p.status === "blocked" ? terminals().find((x) => x.address === p.terminal) : null;
/* spider-look:b-pane-target-status */    const st = isProxy ? projected.status : core && (typeof core.status === "string" ? core.status : core.status?.state) === "error" ? "error" : p.status;
    const pane = p.pane;
    const bottom = paneFrame(layout())?.header?.position === "bottom";
    return h_flex()
      .id(`pane-head-${pane}`)
      .size_full()
      .px(10)
      .gap(8)
      .items_center()
/* spider-look:style-1 */      .bg("#00000000")
      .text_size(12)
/* spider-look:move-pane-hook */      .on_hover((hovered, cx) => { this.hovered = hovered; cx.notify(); })
      .when(Boolean(p.terminal), el => el.on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation(); openOverlay({ mod: "spider-agents", kind: "popup", width: 280, height: 420, props: { ...props(), modId: "spider-agents", moveMenu: { kind: "pane", pane: p.pane, terminal: p.terminal } } });
      }))
      .on_click(() => run("pane.focus", { pane }))
      .when(Boolean(pic), (el) => el.child(pic))
      /* spider-look:spider-header-name */.child((sessionName ?? (spiderKind === "subagent-viewer" ? spiderName : null))
        ? /* spider-look:b-pane-name-shrink */div().flex_shrink_1().min_w(0).max_w(220).truncate().px(8).h(18).flex().items_center().rounded(0).bg(namePill?.background ?? "#ffffff14").font_family(mono).text_size(11).text_color(namePill?.text ?? t.foreground).tooltip(sessionName ?? spiderName).child(italicName(SpiderItalicTextView, `pane-name-${p.pane}`, sessionName ?? spiderName, namePill?.text ?? t.foreground))
        : /* spider-look:b-pane-title-shrink */div().flex_shrink_1().min_w(0).truncate().max_w(260).font_medium().when(spiderRow, el => el.font_family(mono)).text_color(t.foreground).child(spiderName))
      /* spider-look:b-pane-machine-pill */.when(Boolean(projected.machine), el => el.child(renderMachinePill(projected.machine, t, mono, { pane: p.pane, header: headerFacts, binding, host: herdrApi, displayOnly: isProxy })))
      /* spider-look:style-2 */.when(Boolean(spiderParent), el => el.child(/* spider-look:b-pane-parent-shrink */div().flex_shrink_1().min_w(0).max_w(180).truncate().px(8).h(18).flex().items_center().gap(4).rounded(0).bg(parentPill?.background ?? "#ffffff14").font_family(mono).text_size(11).text_color(parentPill?.text ?? t.muted ?? t.dim).tooltip(`Started by ${spiderParent}`).child(svg("mods/spider-agents/corner-up-left.svg").size(11).flex_none().text_color(parentPill?.text ?? t.muted ?? t.dim)).child(italicName(SpiderItalicTextView, `pane-parent-${p.pane}`, spiderParent, parentPill?.text ?? t.muted ?? t.dim))))
      // The cwd is cut in the middle to fit the measured width (about 7 px per monospace character); the full path shows on hover.
      .child(spiderKind === "subagent-viewer" ? div().flex_1() : div().id("spider-path").flex_1().min_w(0).overflow_hidden().whitespace_nowrap().text_ellipsis_middle().font_family(props()?.pathFont ?? "CaskaydiaCove Nerd Font").text_size(11.5).text_color(t.dim)/* spider-look:b-pane-path-tooltip */.tooltip(folder(isProxy ? projected.cwd : p.cwd))
        .on_size_change((size, cx) => { if (size.width !== this.spiderPathWidth) { this.spiderPathWidth = size.width; cx.notify(); } })
        /* spider-look:b-pane-path-display */.child(middlePath(folder(isProxy ? projected.cwd : p.cwd), this.spiderPathWidth === undefined ? 80 : Math.max(1, Math.floor(this.spiderPathWidth / 7)))))
      /* spider-look:moon-working */.when(st === "working" && !paneIsPi && spiderKind !== "subagent-viewer", el => el.child(div().size(12).flex_none().font_family("CaskaydiaCove Nerd Font").text_size(12).line_height(1).text_color(t.working).frames(["\uE3E3", "\uE3E1", "\uE3DF", "\uE3DD", "\uE3DB", "\uE3D9", "\uE3D7", "\uE3D5", "\uE3D3", "\uE3D1", "\uE3CF", "\uE3CD", "\uE3CB", "\uE3C9"], 1000 / 14)))
      .when(st === "blocked", el => el.child(div()/* spider-look:style-3 */.flex_none().px(8).h(18).flex().items_center().rounded(0).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).child("Needs you")))
/* spider-look:style-6 */      .when(st === "error", el => el.child(div().flex_none().px(8).h(18).flex().items_center().rounded(0).bg(t.ansi1 + "26").text_size(10.5).font_semibold().text_color(t.ansi1).child("Error")))
      .when(st === "done", el => el.child(div().size(7).flex_none().rounded(0).bg(t.done)))
      .when(this.hovered, el => el
        .child(this.button(t, `ph-r-${pane}`, "split-right", "pane.split", { direction: "right", pane }))
        .child(this.button(t, `ph-d-${pane}`, "split-down", "pane.split", { direction: "down", pane }))
        .child(this.button(t, `ph-z-${pane}`, p.zoomed ? "unzoom" : "zoom", "pane.zoom", { pane }))
        .child(this.button(t, `ph-x-${pane}`, "close", "pane.close", { pane })));
  }
}
