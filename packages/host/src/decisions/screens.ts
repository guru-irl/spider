import { isDeepStrictEqual } from "node:util";
import { getMarkdownTheme, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import {
  coverTranscript, DecisionScreen, FULLSCREEN_READER_OVERLAY, StatusScreen, renderDecisionPreview, statusAge,
  type DockLink, type IconStyle, type ScreenDraft, type StatusPullRequest, type StatusView,
} from "@spider/ui";
import { piTheme } from "../agents/theme-adapter";
import { DECISION_DB_UNAVAILABLE } from "./actions";
import { decisionShortcut, DEFAULT_DECISION_SHORTCUT, DEFAULT_STATUS_SHORTCUT } from "./config";
import { hasDecisionUi, nativeDecisionCwd, type DecisionSession } from "./session";
import { sessionStatusView, sessionStatusPullRequests, recordStatusView } from "./status-screen";
import { DecisionInputError } from "./store";
import type { DecisionId } from "./types";

export interface DecisionScreenOptions {
  shortcut?: unknown;
  statusShortcut?: unknown;
  iconStyle?(cwd: string): IconStyle;
}
export interface DecisionScreens {
  openDecision(id?: DecisionId): void;
  openStatus(): void;
  dockLinks(): readonly DockLink[];
  ready(): boolean;
  subscribe(listener: () => void): () => void;
  dispose(): void;
}

type Overlay = { done?: () => void } & (
  | { kind: "decisions"; screen?: DecisionScreen; initialId?: DecisionId }
  | { kind: "status"; screen?: StatusScreen; pullRequests: readonly StatusPullRequest[] }
);
type Activation = {
  session: DecisionSession;
  drafts: Map<DecisionId, ScreenDraft>;
  openCount: number;
  status?: StatusView;
  ageTimer?: ReturnType<typeof setTimeout>;
  unsubscribe(): void;
  overlay?: Overlay;
};

const readOpen = (session: DecisionSession) => session.store.list().filter(row => row.state === "open");
const STATUS_REFRESH_MS = 60_000;

export function registerDecisionScreens(
  pi: ExtensionAPI, active: () => DecisionSession | undefined, options: DecisionScreenOptions,
): DecisionScreens {
  let activation: Activation | undefined;
  let installed = false;
  let decisionHint: string | undefined;
  let statusHint: string | undefined;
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
    if (previous.ageTimer) clearTimeout(previous.ageTimer);
    previous.unsubscribe();
    if (previous.overlay) closeOverlay(previous, previous.overlay);
  };

  function armAge(state: Activation): void {
    if (state.ageTimer) clearTimeout(state.ageTimer);
    state.ageTimer = undefined;
    const now = Date.now();
    const next = state.status ? statusAge(state.status.createdAt, now).nextAt : Infinity;
    // Writes in this process notify the activation. A second process can open the same session.
    state.ageTimer = setTimeout(() => {
      if (activation !== state || !ready()) return;
      const previous = state.status;
      try { state.status = sessionStatusView(state.session); } catch { /* Leave the last view intact. */ }
      const ageChanged = Date.now() >= next;
      if (state.overlay?.kind === "status") {
        const overlay = state.overlay;
        let prChanged = false;
        try {
          const rows = sessionStatusPullRequests(state.session);
          prChanged = !isDeepStrictEqual(overlay.pullRequests, rows);
          overlay.pullRequests = rows;
        } catch { /* Leave the last list intact. */ }
        state.session.refreshPullRequests();
        if (prChanged || ageChanged || !isDeepStrictEqual(previous, state.status)) overlay.screen?.refresh();
      }
      if (ageChanged || previous?.createdAt !== state.status?.createdAt) repaintDock();
      armAge(state);
    }, Math.min(STATUS_REFRESH_MS, Math.max(1, next - now)));
    state.ageTimer.unref();
  }

  const open = (overlay: Overlay): void => {
    const state = activation;
    if (!state || !ready()) return;
    const previous = state.overlay;
    if (previous?.kind === overlay.kind) {
      if (overlay.kind === "decisions" && previous.kind === "decisions" && overlay.initialId) {
        if (previous.screen) previous.screen.focusDecision(overlay.initialId);
        else previous.initialId = overlay.initialId;
      }
      return;
    }
    if (previous) closeOverlay(state, previous);
    const { session } = state;
    const { ctx } = session;
    const cwd = nativeDecisionCwd(ctx) ?? ctx.cwd;
    const home = process.env.HOME;
    const projectPath = home && cwd.startsWith(`${home}/`) ? `~${cwd.slice(home.length)}` : cwd;
    state.overlay = overlay;
    const title = overlay.kind === "decisions" ? "Decisions" : "Status";
    const failed = () => {
      if (state.overlay !== overlay) return;
      closeOverlay(state, overlay);
      if (activation === state && session.admitted()) ctx.ui.notify(`Could not open ${title}. Run /doctor.`, "error");
    };
    try {
      const task = ctx.ui.custom<void>((tui, theme, _keys, done) => {
        if (activation !== state || state.overlay !== overlay || !session.admitted()) {
          done();
          return { render: () => [], invalidate() {} };
        }
        overlay.done = done;
        const frame = {
          close: () => closeOverlay(state, overlay),
          requestRender: () => tui.requestRender(),
          height: () => tui.terminal.rows,
          theme: piTheme(theme, options.iconStyle?.(cwd)),
          projectPath,
          sessionName: ctx.sessionManager.getSessionName() || "Untitled session",
        };
        if (overlay.kind === "status") {
          state.status = sessionStatusView(session);
          overlay.pullRequests = sessionStatusPullRequests(session);
          session.refreshPullRequests();
          const previousView = recordStatusView(pi, session, state.status, readOpen(session).map(({ id, title }) => ({ id, title })));
          const screen = new StatusScreen({
            ...frame, shortcutHint: statusHint, currentSessionId: session.sessionId, previousView,
            readStatus: () => state.status ? [state.status] : [], readOpen: () => readOpen(session),
            readPullRequests: () => overlay.pullRequests, openDecision, now: Date.now,
          });
          overlay.screen = screen;
          repaintDock();
          armAge(state);
          return coverTranscript(tui, screen);
        }
        const screen = new DecisionScreen({
          ...frame, shortcutHint: decisionHint,
          readOpen: () => readOpen(session),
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
          initialId: overlay.initialId,
          renderMarkdown: (text, width) => renderDecisionPreview(text, width, getMarkdownTheme()),
        });
        overlay.screen = screen;
        return coverTranscript(tui, screen);
      }, FULLSCREEN_READER_OVERLAY);
      void task.then(() => closeOverlay(state, overlay), failed);
    } catch { failed(); }
  };
  const openDecision = (id?: DecisionId): void => open({ kind: "decisions", initialId: id });
  const openStatus = (): void => open({ kind: "status", pullRequests: [] });

  // Keep the commands and dock usable even if Pi rejects a configured shortcut.
  const decisionDescription = "Open the session's Decisions screen";
  const statusDescription = "Open the session's Status screen";
  if (process.env.PI_SUBAGENT_CHILD !== "1" && typeof pi.registerCommand === "function") {
    pi.registerCommand("decisions", { description: decisionDescription, handler: async () => openDecision() });
    pi.registerCommand("status", { description: statusDescription, handler: async () => openStatus() });
    installed = true;
  }
  function bind(key: KeyId | "off", description: string, handler: () => void): string | undefined {
    if (!installed || key === "off" || typeof pi.registerShortcut !== "function") return;
    try { pi.registerShortcut(key, { description, handler: async () => handler() }); }
    catch { return; }
    const alt = process.platform === "darwin" ? "Option" : "Alt";
    return `${alt}${key.includes("+shift+") ? "+Shift" : ""}+${key.slice(-1).toUpperCase()}`;
  }
  const shortcut = decisionShortcut(options.shortcut) ?? DEFAULT_DECISION_SHORTCUT;
  const statusKey = decisionShortcut(options.statusShortcut) ?? DEFAULT_STATUS_SHORTCUT;
  const collision = shortcut === statusKey && shortcut !== "off";
  decisionHint = bind(shortcut, decisionDescription, openDecision);
  if (!collision) statusHint = bind(statusKey, statusDescription, openStatus);
  let warned = false;

  const offStart = pi.on("session_start", () => {
    reset();
    const session = active();
    if (!installed || !session || !hasDecisionUi(session.ctx)) return;
    let openCount: number;
    try { openCount = readOpen(session).length; } catch { return; }
    const state: Activation = { session, drafts: new Map(), openCount, unsubscribe: () => {} };
    activation = state;
    try { state.status = sessionStatusView(session); } catch { /* Decisions can still open. */ }
    armAge(state);
    if (collision && !warned) {
      warned = true;
      session.ctx.ui.notify(`decisions.statusKey conflicts with decisions.openKey (${statusKey}). Use /status or the dock link.`, "warning");
    }
    state.unsubscribe = session.subscribe(change => {
      if (activation !== state) return;
      if (change.kind === "status") {
        state.status = sessionStatusView(session);
        armAge(state);
        repaintDock();
        if (state.overlay?.kind === "status") state.overlay.screen?.refresh();
      } else if (change.kind === "pull-requests") {
        if (state.overlay?.kind === "status") {
          state.overlay.pullRequests = sessionStatusPullRequests(session);
          state.overlay.screen?.refresh();
        }
      } else {
        const next = readOpen(session).length;
        if (next !== state.openCount) {
          state.openCount = next;
          repaintDock();
        }
        state.overlay?.screen?.refresh();
      }
    });
  });
  const offShutdown = pi.on("session_shutdown", reset);
  return {
    openDecision, openStatus, ready,
    dockLinks() {
      const state = activation;
      if (!state || !ready()) return [];
      const links: DockLink[] = [];
      const { openCount: count, status: latest } = state;
      if (count) links.push({ id: "decisions", label: `${count} open decision${count === 1 ? "" : "s"}`, open: openDecision });
      if (latest) links.push({ id: "status", label: `status · ${statusAge(latest.createdAt, Date.now()).label}`, open: openStatus });
      return links;
    },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    dispose() { installed = false; offStart?.(); offShutdown?.(); reset(); listeners.clear(); },
  };
}
