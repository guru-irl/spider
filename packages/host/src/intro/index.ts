import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { sep } from "node:path";
import { VERSION, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { coverTranscript, FULLSCREEN_READER_OVERLAY, isIntroStyle, renderDocked, StartupHeader, TabbedReader,
  type IconStyle, type IntroTheme, type StartupFacts } from "@spider/ui";
import { hasRemoteFileTarget } from "../herdr/file-tools.js";
import { controlConfig } from "../control.js";
import { modelName } from "../model-name.js";
import { openSessionHistoryDb } from "../session-run-db.js";
import { formatVisitCredits, readVisitUsage } from "./visit-usage.js";
import { beginChange, finishChange, newVisitChanges, summarizeChanges } from "./changes.js";
import { countVisitCompactions, readIntroLedger, readIntroStats, readSpiderStats, type IntroLedgerGrant } from "./stats.js";
import { sessionHistory } from "../session-history.js";
import { createResourceCountReader, observeResources, resourcesDocument } from "./resources.js";
import { installUpdateNotices } from "./update-notices.js";
export { readIntroStats } from "./stats.js";

interface QuitTerminal {
  isRestored(): boolean;
  width(): number;
  write(text: string): void;
}
interface IntroOptions {
  admitted(): boolean;
  ledgerGrant?(): IntroLedgerGrant | undefined;
  /** Signal committed Ledger changes and permission loss from the host's live source. */
  subscribeLedger?(refresh: () => void): () => void;
  piVersion?: string;
  iconStyle?(cwd: string): IconStyle | undefined;
  terminal?: QuitTerminal;
  interactiveMode?: { readonly prototype: object };
}
const tty: QuitTerminal = {
  // In Pi 1.5.2 normal quit restores cooked input before session_shutdown.
  // SIGHUP/SIGTERM emit the same event while input is still raw. Do not write then.
  isRestored: () => process.stdout.isTTY === true && process.stdin.isTTY === true && process.stdin.isRaw === false,
  width: () => process.stdout.columns || 80,
  write: text => { process.stdout.write(text); },
};

interface Visit {
  sessionId: string;
  from: number;
  openedAt: number;
  changes: ReturnType<typeof newVisitChanges>;
}
const visitsKey = Symbol.for("spider.intro.visits");
const processState = globalThis as typeof globalThis & { [visitsKey]?: Map<string, Visit> };

interface Mount {
  visit: Visit;
  context: ExtensionContext;
  facts: StartupFacts;
  theme?: IntroTheme;
  header?: StartupHeader;
  statsRead?: ReturnType<typeof setImmediate>;
  ledgerGeneration: number;
  ledgerDue?: ReturnType<typeof setTimeout>;
  unsubscribeLedger?: () => void;
  branchRead?: AbortController;
  readingResources?: boolean;
  closeResources?: () => void;
  restoreUpdateNotices?: () => void;
}

const oneLine = (text: string) => stripTerminalSequences(text).replace(/[\x00-\x1f\x7f-\x9f]/gu, " ");
const shortCwd = (cwd: string) => cwd === homedir() || cwd.startsWith(homedir() + sep) ? "~" + cwd.slice(homedir().length) : cwd;

function visibleSessionStats(session: ExtensionContext["sessionManager"], now: number): ReturnType<typeof readIntroStats> {
  const unavailable = () => ({ historyUnavailable: true, compactions: 0, turns: 0, ageMs: undefined, runs: undefined, ledger: undefined });
  if (sessionHistory(session).kind === "unknown") return unavailable();
  try { return readIntroStats(session, now); }
  catch (error) {
    if (!(error instanceof Error) || error.message !== "Session history is unavailable") throw error;
    return unavailable();
  }
}

function identity(ctx: ExtensionContext) {
  const model = ctx.model;
  return { model: model ? modelName(ctx.modelRegistry, `${model.provider}/${model.id}`) ?? oneLine(model.name || model.id) : undefined,
    thinking: model ? ctx.thinkingLevel : undefined };
}

export function registerIntro(pi: ExtensionAPI, options: IntroOptions): void {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;
  const terminal = options.terminal ?? tty;
  let mount: Mount | undefined;
  const update = (current: Mount, fields: Partial<StartupFacts>) => {
    if (mount !== current) return;
    current.facts = { ...current.facts, ...fields };
    current.header?.update(current.facts);
  };
  function dispose(keepVisit: boolean): Mount | undefined {
    const previous = mount;
    mount = undefined;
    previous?.unsubscribeLedger?.();
    if (previous?.statsRead) clearImmediate(previous.statsRead);
    if (previous?.ledgerDue) clearTimeout(previous.ledgerDue);
    previous?.branchRead?.abort();
    previous?.restoreUpdateNotices?.();
    previous?.header?.dispose();
    previous?.closeResources?.();
    if (previous && !keepVisit) processState[visitsKey]?.delete(previous.visit.sessionId);
    return previous;
  }
  async function openResources(ctx: ExtensionContext): Promise<void> {
    const current = mount;
    if (!current || ctx.mode !== "tui" || ctx.sessionManager.getSessionId() !== current.visit.sessionId
      || current.readingResources || !options.admitted()) return;
    current.readingResources = true;
    try {
      const snapshot = observeResources(pi, ctx);
      await ctx.ui.custom<void>((tui, theme, _keys, done) => {
        current.closeResources = done;
        return coverTranscript(tui, new TabbedReader(resourcesDocument(snapshot, theme), {
          theme, height: () => tui.terminal.rows, requestRender: () => tui.requestRender(), close: done,
        }));
      }, FULLSCREEN_READER_OVERLAY);
    } catch {
      if (mount === current) ctx.ui.notify?.("Could not open loaded resources.", "warning");
    } finally { current.readingResources = false; current.closeResources = undefined; }
  }
  const description = "Open the loaded resources reader";
  pi.registerShortcut?.("alt+o", { description, handler: openResources });
  pi.registerCommand?.("resources", { description, handler: (_args, ctx) => openResources(ctx) });

  function readDbLater(current: Mount): void {
    if (current.statsRead) return;
    current.statsRead = setImmediate(() => {
      current.statsRead = undefined;
      if (mount !== current) return;
      const generation = current.ledgerGeneration;
      const { visit, context, facts } = current;
      if (!options.admitted() || context.sessionManager.getSessionId() !== visit.sessionId) {
        if (mount !== current || current.ledgerGeneration !== generation) return;
        if (current.ledgerDue) clearTimeout(current.ledgerDue);
        current.ledgerDue = undefined;
        update(current, { session: { ...facts.session, ledger: undefined } });
        return;
      }
      let runs = facts.session.runs;
      try {
        const { db } = openSessionHistoryDb(context.cwd, visit.sessionId);
        try { runs = readSpiderStats(visit.sessionId, false, db).runs; }
        finally { db.close(); }
      } catch { /* Missing or unreadable local history should not hold up the TUI. */ }
      let snapshot: ReturnType<typeof readIntroLedger>;
      try { snapshot = readIntroLedger(options.ledgerGrant?.(), visit.sessionId, Date.now()); }
      catch { /* A missing or retired host grant is unavailable. */ }
      // The resolver can synchronously signal invalidation or retire this mount.
      if (mount !== current || current.ledgerGeneration !== generation) return;
      if (current.ledgerDue) clearTimeout(current.ledgerDue);
      current.ledgerDue = undefined;
      if (snapshot?.nextDue != null) {
        const delay = Math.min(2_147_483_647, Math.max(0, snapshot.nextDue - Date.now()));
        current.ledgerDue = setTimeout(() => { current.ledgerDue = undefined; readDbLater(current); }, delay);
        current.ledgerDue.unref?.();
      }
      update(current, { session: { ...facts.session, runs, ledger: snapshot?.counts } });
    });
    current.statsRead.unref?.();
  }
  pi.on("session_start", (event, ctx) => {
    dispose(event?.reason === "reload");
    if (ctx?.mode !== "tui" || !ctx.hasUI || !ctx.ui?.setHeader || !options.admitted()) return;
    const sessionId = ctx.sessionManager?.getSessionId?.();
    if (!sessionId) return;
    const now = Date.now();
    const visits = processState[visitsKey] ??= new Map();
    const visit = (event?.reason === "reload" && visits.get(sessionId)) || { sessionId, from: now, openedAt: performance.now(), changes: newVisitChanges() };
    visits.set(sessionId, visit);
    const readResources = createResourceCountReader(pi, ctx);
    const facts: StartupFacts = {
      version: options.piVersion ?? VERSION,
      iconStyle: options.iconStyle?.(ctx.cwd), cwd: oneLine(shortCwd(ctx.cwd)), ...identity(ctx),
      session: visibleSessionStats(ctx.sessionManager, now), resources: readResources(),
    };
    const current: Mount = { visit, context: ctx, facts, ledgerGeneration: 0 };
    mount = current;
    ctx.ui.setHeader((tui, theme) => {
      current.theme = theme;
      const reducedMotion = process.env.PI_REDUCED_MOTION === "1" || process.env.NO_ANIMATION === "1"
        || ("reducedMotion" in tui.terminal && tui.terminal.reducedMotion === true);
      const intro = controlConfig("get", ctx.cwd, "ui.intro");
      return current.header = new StartupHeader(theme, current.facts, {
        requestRender: () => tui.requestRender(), openResources: () => { void openResources(current.context); },
        intro: isIntroStyle(intro) ? intro : undefined, reducedMotion, readResources,
      });
    });
    if (options.interactiveMode && current.header) {
      const off = controlConfig("get", ctx.cwd, "ui.updateNotice") === "off";
      current.restoreUpdateNotices = installUpdateNotices(options.interactiveMode,
        () => mount === current && options.admitted() ? current.header : undefined, off);
    }
    const unsubscribeLedger = options.subscribeLedger?.(() => {
      if (mount !== current) return;
      current.ledgerGeneration++;
      if (current.ledgerDue) clearTimeout(current.ledgerDue);
      current.ledgerDue = undefined;
      if (current.facts.session.ledger !== undefined) {
        update(current, { session: { ...current.facts.session, ledger: undefined } });
      }
      readDbLater(current);
    });
    if (mount !== current) { unsubscribeLedger?.(); return; }
    current.unsubscribeLedger = unsubscribeLedger;
    readDbLater(current);
    const branchRead = current.branchRead = new AbortController();
    execFile("git", ["branch", "--show-current"], { cwd: ctx.cwd, timeout: 500, signal: branchRead.signal, maxBuffer: 4096 }, (err, output) => {
      current.branchRead = undefined;
      if (!err && output.trim()) update(current, { branch: oneLine(output.trim()) });
    });
  });
  function refresh(ctx: ExtensionContext): void {
    const current = mount;
    if (!current) return;
    current.ledgerGeneration++;
    current.context = ctx;
    if (ctx.sessionManager?.getSessionId() !== current.visit.sessionId || !options.admitted()) {
      if (current.ledgerDue) clearTimeout(current.ledgerDue);
      current.ledgerDue = undefined;
      update(current, { session: { ...current.facts.session, ledger: undefined } });
      return;
    }
    const session = visibleSessionStats(ctx.sessionManager, Date.now());
    // Clear Ledger counts until a fresh grant confirms the current binding.
    update(current, { ...identity(ctx), session: { ...session, runs: current.facts.session.runs, ledger: undefined } });
    readDbLater(current);
  }
  pi.on("turn_end", (_event, ctx) => refresh(ctx));
  pi.on("session_compact", (_event, ctx) => refresh(ctx));
  pi.on("session_tree", (_event, ctx) => refresh(ctx));
  pi.on("model_select", (_event, ctx) => refresh(ctx));
  pi.on("thinking_level_select", (_event, ctx) => refresh(ctx));

  pi.on("tool_call", async (event, ctx) => {
    if (mount && options.admitted() && (event.toolName === "edit" || event.toolName === "write") && !hasRemoteFileTarget("on" in event.input ? event.input.on : undefined)) {
      await beginChange(mount.visit.changes, ctx.cwd, event.toolCallId, event.input.path);
    }
  });
  pi.on("tool_result", async event => {
    if (mount && options.admitted() && (event.toolName === "edit" || event.toolName === "write") && !hasRemoteFileTarget("on" in event.input ? event.input.on : undefined)) {
      await finishChange(mount.visit.changes, event.toolCallId, event.isError);
    }
  });
  pi.on("session_shutdown", async (event, ctx) => {
    const previous = dispose(event?.reason === "reload");
    if (!previous?.theme || ctx?.mode !== "tui" || event?.reason !== "quit" || !terminal.isRestored()) return;
    const { visit, theme } = previous;
    const timeMs = performance.now() - visit.openedAt;
    const usage = readVisitUsage(ctx.sessionManager, visit.from);
    const creditLabel = usage?.credits !== null && usage?.credits !== undefined
      ? formatVisitCredits(usage.credits) : undefined;
    const sessionName = oneLine(ctx.sessionManager.getSessionName() ?? "").trim() || undefined;
    let compactions = 0, historyUnavailable = sessionHistory(ctx.sessionManager).kind === "unknown";
    if (!historyUnavailable) {
      try { compactions = countVisitCompactions(ctx.sessionManager, visit.from); }
      catch (error) {
        if (!(error instanceof Error) || error.message !== "Session history is unavailable") throw error;
        historyUnavailable = true;
      }
    }
    const lines = renderDocked(terminal.width(), theme, {
      sessionName, creditLabel, timeMs, usage, changes: summarizeChanges(visit.changes), compactions, historyUnavailable,
    });
    // Pi emits its own persisted-session resume command immediately after this hook.
    if (lines.length > 0) terminal.write(`\n${lines.join("\n")}\n`);
  });
}
