import { getMarkdownTheme, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DecisionScreen, FULLSCREEN_READER_OVERLAY, renderDecisionPreview, type DockLink, type IconStyle, type ScreenDraft } from "@spider/ui";
import { piTheme } from "../agents/theme-adapter";
import { DECISION_DB_UNAVAILABLE } from "./actions";
import { decisionShortcut, DEFAULT_DECISION_SHORTCUT } from "./config";
import { hasDecisionUi, nativeDecisionCwd, type DecisionSession } from "./session";
import { DecisionInputError } from "./store";
import type { DecisionId } from "./types";

export interface DecisionScreenOptions {
  shortcut?: unknown;
  iconStyle?(cwd: string): IconStyle;
}
export interface DecisionScreens {
  openDecision(id?: DecisionId): void;
  dockLinks(): readonly DockLink[];
  ready(): boolean;
  subscribe(listener: () => void): () => void;
  dispose(): void;
}

type Overlay = { screen?: DecisionScreen; done?: () => void; initialId?: DecisionId };
type Activation = {
  session: DecisionSession;
  drafts: Map<DecisionId, ScreenDraft>;
  openCount: number;
  unsubscribe(): void;
  overlay?: Overlay;
};

export function registerDecisionScreens(
  pi: ExtensionAPI, active: () => DecisionSession | undefined, options: DecisionScreenOptions,
): DecisionScreens {
  let activation: Activation | undefined;
  let installed = false;
  let shortcutHint: string | undefined;
  const listeners = new Set<() => void>();
  const repaintDock = () => { for (const listener of listeners) listener(); };
  const ready = (): boolean => installed && activation !== undefined && activation.session === active();
  const closeOverlay = (state: Activation, overlay: Overlay): void => {
    if (state.overlay !== overlay) return;
    state.overlay = undefined;
    overlay.screen?.dispose();
    overlay.done?.();
  };
  const reset = () => {
    const previous = activation;
    activation = undefined;
    if (!previous) return;
    previous.unsubscribe();
    if (previous.overlay) closeOverlay(previous, previous.overlay);
  };

  const openDecision = (id?: DecisionId): void => {
    const state = activation;
    if (!state || !ready()) return;
    if (state.overlay) {
      if (id && state.overlay.screen) state.overlay.screen.focusDecision(id);
      else if (id) state.overlay.initialId = id;
      return;
    }
    const { session } = state;
    const { ctx } = session;
    const cwd = nativeDecisionCwd(ctx) ?? ctx.cwd;
    const home = process.env.HOME;
    const projectPath = home && cwd.startsWith(`${home}/`) ? `~${cwd.slice(home.length)}` : cwd;
    const overlay: Overlay = { initialId: id };
    state.overlay = overlay;
    const failed = () => {
      if (state.overlay === overlay) {
        closeOverlay(state, overlay);
        if (activation === state && session.admitted()) ctx.ui.notify("Could not open Decisions. Run /doctor.", "error");
      }
    };
    try {
      const task = ctx.ui.custom<void>((tui, theme, _keys, done) => {
        if (activation !== state || state.overlay !== overlay || !session.admitted()) {
          done();
          return { render: () => [], invalidate() {} };
        }
        overlay.done = done;
        const screen = new DecisionScreen({
          readOpen: () => session.store.list().filter(row => row.state === "open"),
          markSeen: (id, revision) => { if (session.admitted()) session.store.markSeen(id, revision); },
          submit: draft => {
            try { session.submit(draft); }
            catch (error) {
              if (error instanceof DecisionInputError || !session.admitted()) throw error;
              throw new Error(DECISION_DB_UNAVAILABLE);
            }
          },
          takeWithdrawal: id => {
            const row = session.store.list().find(row => row.id === id);
            return row?.state === "withdrawn" ? row.withdrawReason : undefined;
          },
          drafts: state.drafts,
          close: () => closeOverlay(state, overlay),
          requestRender: () => tui.requestRender(),
          height: () => tui.terminal.rows,
          theme: piTheme(theme, options.iconStyle?.(cwd)),
          projectPath,
          sessionName: ctx.sessionManager.getSessionName() || "Untitled session",
          initialId: overlay.initialId,
          shortcutHint,
          renderMarkdown: (text, width) => renderDecisionPreview(text, width, getMarkdownTheme()),
        });
        overlay.screen = screen;
        return screen;
      }, FULLSCREEN_READER_OVERLAY);
      void task.then(() => closeOverlay(state, overlay), failed);
    } catch { failed(); }
  };

  // Access via the slash command even when Pi rejects the configured shortcut.
  if (process.env.PI_SUBAGENT_CHILD !== "1" && typeof pi.registerCommand === "function") {
    pi.registerCommand("decisions", { description: "Open the session's Decisions screen", handler: async () => openDecision() });
    installed = true;
  }
  const shortcut = decisionShortcut(options.shortcut) ?? DEFAULT_DECISION_SHORTCUT;
  if (installed && shortcut !== "off" && typeof pi.registerShortcut === "function") {
    try {
      pi.registerShortcut(shortcut, { description: "Open the session's Decisions screen", handler: async () => openDecision() });
      const alt = process.platform === "darwin" ? "Option" : "Alt";
      shortcutHint = `${alt}${shortcut.includes("+shift+") ? "+Shift" : ""}+${shortcut.at(-1)!.toUpperCase()}`;
    } catch { /* The dock and command are still usable. */ }
  }

  const offStart = pi.on("session_start", () => {
    reset();
    const session = active();
    if (!installed || !session || !hasDecisionUi(session.ctx)) return;
    const count = () => session.store.list().filter(row => row.state === "open").length;
    let openCount: number;
    try { openCount = count(); } catch { return; }
    const state: Activation = { session, drafts: new Map(), openCount, unsubscribe: () => {} };
    activation = state;
    state.unsubscribe = session.subscribe(change => {
      if (activation !== state || change.kind === "status") return;
      const next = count();
      if (next !== state.openCount) {
        state.openCount = next;
        repaintDock();
      }
      state.overlay?.screen?.refresh();
    });
  });
  const offShutdown = pi.on("session_shutdown", reset);
  return {
    openDecision, ready,
    dockLinks() {
      const count = ready() ? activation?.openCount ?? 0 : 0;
      return count ? [{ id: "decisions", label: `${count} open decision${count === 1 ? "" : "s"}`, shortcutHint, open: () => openDecision() }] : [];
    },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    dispose() { installed = false; offStart?.(); offShutdown?.(); reset(); listeners.clear(); },
  };
}
