import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import type { Component, Focusable, TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import type { RunId } from "@spider/herdr/contracts";
import type { Db } from "@spider/db-core";
import { AgentStore, AgentFooter, AgentsTable, coverTranscript, FULLSCREEN_READER_OVERLAY, prepareTranscriptCover, type DockItems, type DockLink, type IconStyle, type RunCostFormatter } from "@spider/ui";
import type { RunTranscriptSource } from "../herdr/run-transcript.js";
import { createRunViewOverlay, type RunViewOverlay, type RunViewOverlayOptions } from "../run-view/overlay.js";
import { guardParentSearch, supportsRunView } from "../run-view/search-guard.js";
import { SHIM_RELINK } from "../shim-version";
import type { AgentActions } from "./actions";
import { createRunSource } from "./run-source";
import { piTheme } from "./theme-adapter";

export type AgentsHostUi = Pick<ExtensionUIContext, "setWidget" | "custom" | "notify">;
interface HostPi {
  registerShortcut?(key: string, opts: { description?: string; handler: (ctx: unknown) => void }): void;
  registerCommand?(name: string, def: { description?: string; handler: (args?: unknown) => void }): void;
}
export interface RunViewHost {
  components: RunViewOverlayOptions["components"];
  readSettings?(cwd: string): Pick<RunViewOverlayOptions, "hideThinking" | "outputPad">;
  builtInRenderers?: RunViewOverlayOptions["builtInRenderers"];
}
interface Deps {
  db: Db;
  sessionId: string;
  actions?: AgentActions;
  showFooter?: boolean;
  decisionDock?: { dockLinks(): readonly DockLink[]; subscribe(listener: () => void): () => void };
  dockItems?: DockItems;
  registration?: AgentsUIRegistration;
  formatRunCost?: RunCostFormatter;
  iconStyle?: IconStyle;
  spiderGlyphs?: boolean;
  modelName?: (model: string) => string | undefined;
  piVersion?: string;
  runView?: RunViewHost & { cwd: string; ownerName?: string | null; isCurrent(): boolean; createSource(): RunTranscriptSource };
}

const WIDGET = "spider-agents";
type OpenAgents = (runId?: string) => void | Promise<void>;
type Interaction = { tui?: TUI; close?(): void };
export interface AgentsUIRegistration {
  open(runId?: string): Promise<void>;
  activate(openOverlay: OpenAgents): () => void;
}

/** Call once per extension factory, not per module or session_start. */
export function registerAgentsUI(pi: HostPi): AgentsUIRegistration {
  let current: OpenAgents | undefined;
  const open = async (runId?: string) => {
    if (!current) throw new Error("Spider agents view is unavailable in this session.");
    await current(runId);
  };
  pi.registerCommand?.("agents", { description: "Open the Spider agents table or /agents <run-id>",
    handler: args => open(typeof args === "string" ? args.trim() || undefined : undefined),
  });
  try { pi.registerShortcut?.("alt+shift+up", { description: "Open the Spider agents table", handler: () => open() }); }
  catch { /* the command remains available */ }
  return { open, activate(openOverlay) {
    current = openOverlay;
    return () => { if (current === openOverlay) current = undefined; };
  } };
}

export function installAgentsUI(pi: HostPi, ctx: { ui: AgentsHostUi }, deps: Deps): () => void {
  const source = createRunSource(deps.db, deps.sessionId);
  const store = new AgentStore(source, Date.now, deps.formatRunCost);
  store.start();
  let mounted = false, disposed = false;
  let footerTui: TUI | undefined;
  let interaction: Interaction | undefined;
  const isCurrent = () => !disposed && deps.runView?.isCurrent() !== false;
  const repaint = () => (interaction?.tui ?? footerTui)?.requestRender();
  const dockItems = deps.showFooter !== false ? deps.dockItems : undefined;
  const themeAdapter = (theme: Theme) => piTheme(theme, deps.iconStyle, deps.spiderGlyphs, deps.modelName);

  function syncWidget() {
    const active = !disposed && ((deps.showFooter !== false && (store.hasActive() || Boolean(dockItems?.size))) || Boolean(deps.decisionDock?.dockLinks().length));
    if (active && !mounted) {
      ctx.ui.setWidget(WIDGET, (widgetTui, theme) => {
        footerTui = widgetTui;
        prepareTranscriptCover(widgetTui);
        const footer = new AgentFooter(store, themeAdapter(theme), {
          showAgents: deps.showFooter !== false,
          dockItems,
          openAgents: () => { void openOverlay(); },
          decisionLinks: deps.decisionDock ? () => deps.decisionDock!.dockLinks() : undefined,
        });
        return {
          render: (width: number) => footer.render(width),
          invalidate: () => footer.invalidate(),
          handleMouse: (event: TuiMouseEvent) => footer.handleMouse(event),
          dispose: () => { if (footerTui === widgetTui) footerTui = undefined; },
        };
      }, { placement: "aboveEditor" });
    } else if (!active && mounted) ctx.ui.setWidget(WIDGET, undefined);
    mounted = active;
  }

  async function openOverlay(directId?: string) {
    if (!isCurrent() || interaction) return;
    const state: Interaction = {};
    interaction = state;
    try {
      await ctx.ui.custom<void>((tui, theme, keys, done) => {
        state.tui = tui;
        if (!isCurrent() || interaction !== state) {
          done();
          return { render: () => [], invalidate() {} };
        }
        prepareTranscriptCover(tui);
        let focused = false, closed = false, run: RunViewOverlay | undefined, offSearch: (() => void) | undefined;
        const table = new AgentsTable(store, { theme: themeAdapter(theme), height: () => tui.terminal.rows,
          requestRender: repaint, drill: drill, close, formatRunCost: deps.formatRunCost,
        });
        const component: Component & Focusable & { dispose(): void; capturesViewportInput: true } = {
          capturesViewportInput: true,
          get focused() { return focused; },
          set focused(value) { focused = value; if (run) run.focused = value; },
          render: width => closed ? [] : run ? run.render(width) : table.render(width),
          invalidate: () => { run?.invalidate(); table.invalidate(); },
          handleInput: data => { if (!closed) (run ?? table).handleInput(data); },
          handleMouse: event => closed ? undefined : run ? run.handleMouse?.(event)
            : table.handleMouse(event) ?? (event.type === "wheel" ? { handled: true } : undefined),
          dispose: close,
        };
        state.close = close;
        if (directId && !drill(directId)) close();
        return coverTranscript(tui, component);

        function dropRun() {
          const old = run;
          run = undefined;
          offSearch?.(); offSearch = undefined;
          old?.dispose();
        }
        function close() {
          if (closed) return;
          closed = true;
          dropRun();
          if (interaction === state) interaction = undefined;
          // Pi's overlay completion removes its own handle, even beneath a foreign dialog.
          done();
        }
        function drill(id: string): boolean {
          if (!isCurrent() || closed || run) return false;
          const host = deps.runView;
          if (!deps.piVersion || !host) {
            ctx.ui.notify(`Run view needs a relinked Spider shim: ${SHIM_RELINK}`, "info");
            return false;
          }
          if (!supportsRunView(deps.piVersion)) {
            ctx.ui.notify("Run view needs Pi 1.5.2, 1.6.0, 1.10.0, 1.11.0 or 1.12.0. The Agents table still works.", "info");
            return false;
          }
          const restoreSearch = guardParentSearch(tui, deps.piVersion, () => run ? component : undefined);
          if (!restoreSearch) {
            ctx.ui.notify("Run view cannot use this Pi layout. The Agents table still works.", "info");
            return false;
          }
          offSearch = restoreSearch;
          const readRun = () => isCurrent() ? store.getById(id) : undefined;
          let transcript: RunTranscriptSource | undefined;
          try {
            transcript = host.createSource();
            run = createRunViewOverlay({ tui, theme, keys, components: host.components,
              ...host.readSettings?.(host.cwd), builtInRenderers: host.builtInRenderers,
              runId: id as RunId, cwd: host.cwd, ownerName: host.ownerName, source: transcript, readRun, subscribeFacts: fn => store.onChange(fn),
              readNotices: () => isCurrent() ? source.listNotices(id) : [],
              message: deps.actions && (text => deps.actions!.message(id, text)), kill: deps.actions?.kill,
              notify: text => ctx.ui.notify(text, "error"),
              isCurrent, iconStyle: deps.iconStyle, spiderGlyphs: deps.spiderGlyphs,
              back() {
                if (directId) close();
                else { table.keepReturnRow(readRun()); dropRun(); repaint(); }
              },
            });
            run.focused = focused;
            repaint();
            return true;
          } catch {
            dropRun(); transcript?.dispose();
            ctx.ui.notify("Run view could not open. The Agents table still works.", "error");
            return false;
          }
        }
      }, FULLSCREEN_READER_OVERLAY);
    } catch { if (!disposed) ctx.ui.notify("Spider agents could not open.", "error"); }
    finally {
      if (interaction === state) { state.close?.(); interaction = undefined; }
    }
  }

  const onChange = () => { syncWidget(); repaint(); };
  const offChange = store.onChange(onChange);
  const offDock = deps.decisionDock?.subscribe(onChange);
  const offItems = dockItems?.subscribe(onChange);
  syncWidget();
  const ticker = setInterval(() => {
    if ((mounted || interaction) && (store.hasActive() || (interaction && store.expireFinished()))) repaint();
  }, 100);
  ticker.unref();

  const registration = deps.registration ?? registerAgentsUI(pi);
  const deactivate = registration.activate(openOverlay);
  return function dispose() {
    if (disposed) return;
    disposed = true;
    deactivate(); offChange(); offDock?.(); offItems?.(); store.stop(); clearInterval(ticker);
    if (mounted) ctx.ui.setWidget(WIDGET, undefined);
    interaction?.close?.();
    interaction = undefined;
  };
}
