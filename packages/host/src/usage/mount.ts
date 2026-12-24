import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { paths } from "@spider/db-core";
import { watchFile, unwatchFile } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { controlConfig } from "../control.js";
import { resolveSessionRunProject, sessionStateProject } from "../session-run-db.js";
import { makeConfigReloader } from "../config-reload.js";
import { readUsageConfig } from "./config.js";
import { billingPeriod, computePace } from "./billing-pace.js";
import { calibrationFallback } from "./calibration.js";
import { counterSnapshotIsFresh } from "./counter-freshness.js";
import { usageDoctorLines, dashboardAssetsStatus } from "./doctor.js";
import { readUsageServerCrashDiagnostics } from "./server-runtime.js";
import { homedir } from "node:os";
import { isAbsolute, relative, sep, join } from "node:path";
import type { UsageConfig } from "./config.js";
import { sessionHistory, type HistoryCursor } from "../session-history.js";
import { FooterAccumulator } from "./footer-state.js";
import { createUsageFooter, inHerdrPane, type FooterInput } from "./footer.js";
import { UsageRuntime } from "./runtime.js";
import { PANEL_USAGE_BINDING, type PanelUsage } from "./protocol.js";
import type { UsageRoots } from "./discovery.js";
import { modelNamesFile, writeModelNames } from "./model-names.js";
import { backgroundWarning, isParentTui, onWarningsChanged, openWarnings, registerWarningFooter, unseenWarnings } from "../warnings/index.js";

/** Pi and the detached dashboard must consume the same ledger and discovery roots. */
export function resolveUsageRoots(): UsageRoots {
  const agentDir = getAgentDir();
  return {
    registryDb: join(paths.globalRoot, "spider.db"), ledgerFile: join(paths.globalRoot, "usage.db"),
    sessionsDir: join(agentDir, "sessions"), authPath: join(agentDir, "auth.json"), leaseDir: join(paths.globalRoot, "usage-leases"),
  };
}

function displayCwd(cwd: string): string {
  const tail = relative(homedir(), cwd);
  return tail === "" ? "~" : !isAbsolute(tail) && tail !== ".." && !tail.startsWith(`..${sep}`) ? `~${sep}${tail}` : cwd;
}

/** Async callbacks must never crash pi, including when notification delivery fails. */
function guarded(callback: () => void, source: string, warn: (message: string) => void): () => void {
  let logged = false;
  return () => {
    try { callback(); }
    catch {
      if (logged) return;
      logged = true;
      try { warn(`[spider usage] ${source} failed; will retry`); } catch { /* best effort */ }
    }
  };
}

// Pi exposes this method at runtime but omits it from ReadonlySessionManager.
function getEntryCount(manager: ExtensionContext["sessionManager"]): number | undefined {
  const counted = manager as typeof manager & { getEntryCount?: () => number };
  return typeof counted.getEntryCount === "function" ? counted.getEntryCount() : undefined;
}

/** Owns only the terminal footer, never the independent spider agents widget. */
export function mountUsage(pi: ExtensionAPI, ctx: ExtensionContext, runtime: UsageRuntime, config: UsageConfig, admitted: () => boolean = () => true): { refresh(): void; configure(config: UsageConfig): void; dispose(): void } {
  let current = ctx;
  let settings = config;
  let disposed = false;
  let footerOwnership: "unclaimed" | "owned" | "replaced" = "unclaimed";
  let workingSince: number | undefined;
  let file: string | undefined, sessionId: string | undefined;
  let count = 0, cursor: string | undefined;
  // Stock Pi counts unique IDs, but getEntries retains duplicate records in loaded sessions.
  let trackedCount: number | undefined;
  let physicalCursor: HistoryCursor | undefined;
  let previousManager: ExtensionContext["sessionManager"] | undefined;
  let sessionName: string | null = null;
  let contextDirty = true;
  let contextCache: { count: number | undefined; leaf: string | null | undefined; model: string; value: NonNullable<FooterInput["context"]> } | undefined;
  let component: ReturnType<typeof createUsageFooter> | undefined;
  let tick: ReturnType<typeof setInterval> | undefined;
  const subscriptions: (() => void)[] = [];
  const totals = new FooterAccumulator();
  let input: FooterInput;
  // Appearance is read once per folder and session, not on refresh ticks.
  let appearance: { cwd: string; inPane: boolean; iconStyle: NonNullable<FooterInput["iconStyle"]> } | undefined;
  const child = process.env.PI_SUBAGENT_CHILD === "1";
  const eligible = () => isParentTui(current) && admitted();
  const canMountFooter = () => !disposed && settings.footer && eligible();

  function disposeComponent(): void {
    const previous = component;
    component = undefined;
    previous?.dispose();
  }
  function releaseFooter(): void {
    disposeComponent();
    if (footerOwnership === "owned") {
      footerOwnership = "unclaimed";
      current.ui.setFooter(undefined);
      current.ui.setWorkingVisible?.(true);
    }
  }
  function refresh(reset = false): void {
    if (!canMountFooter()) return;
    const manager = current.sessionManager;
    const nextFile = manager.getSessionFile(), nextId = manager.getSessionId();
    const replaced = file !== nextFile || sessionId !== nextId;
    if (replaced && (file !== undefined || sessionId !== undefined)) {
      workingSince = undefined;
      releaseFooter();
      footerOwnership = "unclaimed";
    }
    if (footerOwnership === "replaced") return;
    // Billing is physical history, including abandoned branches and summaries.
    const history = sessionHistory(manager);
    const managerChanged = previousManager !== manager || (history.kind === "stock" && physicalCursor !== undefined);
    const read = history.kind === "windowed" ? history.usageDelta(replaced || managerChanged ? undefined : physicalCursor) : undefined;
    const unavailable = history.kind === "unknown" || read?.kind === "unknown";
    const delta = read?.kind === "known" ? read.value : undefined;
    const entryCount = unavailable ? undefined : delta ? delta.cursor.nextOrdinal : getEntryCount(manager);
    const tracked = entryCount !== undefined && typeof manager.getLeafId === "function";
    const leaf = tracked ? manager.getLeafId() : undefined;
    if (unavailable) {
      physicalCursor = undefined;
    } else if (delta) {
      if (delta.restart || physicalCursor?.nextOrdinal !== entryCount || reset) {
        const nextName = pi.getSessionName() ?? null;
        if (delta.restart) totals.reset([]);
        totals.appendUsageFacts(delta.facts);
        sessionName = nextName;
      }
      physicalCursor = delta.cursor;
    } else if (!tracked || reset || replaced || managerChanged || entryCount !== trackedCount) {
      const entries = manager.getEntries();
      const nextName = pi.getSessionName() ?? null;
      if (reset || replaced || managerChanged || entries.length < count || (count > 0 && entries[count - 1]?.id !== cursor)) totals.reset(entries);
      else totals.append(entries.slice(count));
      count = entries.length; cursor = entries[count - 1]?.id; trackedCount = entryCount; sessionName = nextName;
      physicalCursor = undefined;
    }
    file = nextFile; sessionId = nextId; previousManager = unavailable ? undefined : manager;
    const model = current.model;
    const modelKey = model ? JSON.stringify([model.provider, model.id, model.api, model.contextWindow]) : "";
    if (!tracked || reset || replaced || managerChanged || delta?.restart || contextDirty || !contextCache ||
        contextCache.count !== entryCount || contextCache.leaf !== leaf || contextCache.model !== modelKey) {
      contextDirty = true;
      const value = current.getContextUsage() ?? { percent: 0, contextWindow: model?.contextWindow ?? 0 };
      contextCache = { count: entryCount, leaf, model: modelKey, value };
      contextDirty = false;
    }
    const subscription = !!model && (model.provider === "kimi-coding" ||
      (current.modelRegistry.isUsingOAuth(model) && current.modelRegistry.getProvider(model.provider)?.auth?.oauth?.isSubscription === true));
    const runtimeSnapshot = runtime.snapshot();
    const snapshot = runtimeSnapshot.counter;
    const now = Date.now();
    const latest = snapshot && !runtimeSnapshot.errorCode && counterSnapshotIsFresh(snapshot.latest, now, snapshot.nextPollAt) ? snapshot.latest : null;
    const period = billingPeriod(now, latest ?? undefined);
    const budget = latest && snapshot && "budgetBound" in snapshot && snapshot.budgetBound === true ? settings.monthlyBudget : undefined;
    const sameMonth = runtimeSnapshot.monthPeriod?.start === period.start && runtimeSnapshot.monthPeriod.end === period.end;
    const pace = computePace({ now, snapshots: latest ? [latest] : [], budget,
      correctedMonth: sameMonth ? runtimeSnapshot.monthUsed ?? null : null, correctedWindow: null });
    if (appearance?.cwd !== current.cwd) appearance = {
      cwd: current.cwd,
      inPane: Boolean(process.env.HC_TERMINAL_ID) && inHerdrPane(process.env, controlConfig("get", current.cwd, "herdr.enabled")),
      iconStyle: controlConfig("get", current.cwd, "ui.icons") === "nerd" ? "nerd" : "text",
    };
    input = {
      iconStyle: appearance.iconStyle,
      cwd: displayCwd(current.cwd), branch: null, statuses: new Map(), sessionName, inPane: appearance.inPane,
      modelId: model?.id ?? null, modelName: model?.name?.trim() || null, thinking: model?.reasoning ? (pi.getThinkingLevel?.() ?? current.thinkingLevel ?? "off") : "off",
      context: contextCache.value, historyUnavailable: unavailable,
      // The physical transcript has no reliable payer or reset partition.
      // A month calibration cannot be applied to its accumulated total.
      subscription, totals: totals.snapshot(), monthlyBudget: budget, monthUsed: pace.used, monthPeriodStart: pace.period.start,
      counter: { availability: snapshot?.availability === "disabled" ? "disabled" : latest ? "available" : "unavailable", snapshot: latest },
    };
    if (footerOwnership === "unclaimed") {
      if (workingSince === undefined && current.isIdle?.() === false) workingSince = now;
      footerOwnership = "owned";
      current.ui.setFooter((tui, theme, footerData) => {
        disposeComponent();
        const footer = createUsageFooter(() => ({ ...input, warnings: unseenWarnings(nextId) }), theme, footerData, () => tui.requestRender(), () => {
          stopWarnings();
          unregisterWarningFooter();
          if (component !== footer) return; // Spider already detached it on its own release path.
          component = undefined;
          footerOwnership = "replaced";
          current.ui.setWorkingVisible?.(true);
        }, () => { void openWarnings(pi, current); });
        const stopWarnings = onWarningsChanged(nextId, footer.refresh);
        const unregisterWarningFooter = registerWarningFooter(manager, nextId, canMountFooter);
        component = footer;
        footer.setWorking(workingSince);
        return footer;
      });
      current.ui.setWorkingVisible?.(false);
    }
    component?.refresh();
  }
  const tickRefresh = guarded(() => refresh(), "footer tick", message => {
    if (current.hasUI) backgroundWarning(current, message, "usage");
    else current.ui?.notify?.(message, "warning");
  });
  function saveModelNames(): void {
    if (eligible()) writeModelNames(modelNamesFile(resolveUsageRoots().ledgerFile), current.modelRegistry);
  }
  function configure(next: UsageConfig): void {
    if (disposed || child) return;
    saveModelNames();
    const changed = settings.footer !== next.footer;
    settings = next;
    runtime.configure(next.counterPoll, next.calibration);
    if (!canMountFooter()) {
      releaseFooter(); if (tick) clearInterval(tick); tick = undefined;
    } else {
      refresh(changed);
      if (!tick) { tick = setInterval(tickRefresh, 1000); tick.unref?.(); }
    }
  }
  function dispose(): void {
    if (disposed) return;
    disposed = true;
    if (tick) clearInterval(tick); tick = undefined;
    for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
    releaseFooter();
  }
  if (isParentTui(current)) {
    const update = (_event: unknown, next: ExtensionContext) => { current = next; contextDirty = true; refresh(); };
    subscriptions.push(pi.on("agent_start", () => {
      contextDirty = true;
      workingSince ??= Date.now();
      component?.setWorking(workingSince);
    }), pi.on("agent_end", () => {
      contextDirty = true;
      workingSince = undefined;
      component?.setWorking();
    }), pi.on("message_end", update), pi.on("turn_end", update), pi.on("agent_settled", update),
      pi.on("session_compact", update), pi.on("session_info_changed", update), pi.on("model_select", (event, next) => { current = next; saveModelNames(); update(event, next); }), pi.on("thinking_level_select", update),
      pi.on("session_tree", (_event, next) => { current = next; refresh(true); }),
      pi.on("session_start", (_event, next) => {
        // Same-instance hosts can replace contexts without a shutdown. Release the old UI first.
        workingSince = undefined; appearance = undefined; physicalCursor = undefined;
        releaseFooter(); footerOwnership = "unclaimed"; current = next; saveModelNames(); refresh(true);
      }), pi.on("session_shutdown", dispose));
    configure(config);
  }
  return { refresh, configure, dispose };
}

/** Registration is inert. The parent session lifecycle owns the worker and config watcher. */
export function registerUsage(pi: ExtensionAPI, bundleUrl: string | URL, admitted: () => boolean = () => true): {
  reload(): void; pause(): Promise<void>; resume(): Promise<void>;
  snapshot(): ReturnType<UsageRuntime["snapshot"]> | undefined;
  readPanel(now: number, sessionId: string, budget?: number): Promise<PanelUsage | null>;
  doctor(): Promise<ReturnType<typeof usageDoctorLines>>;
} {
  let current: ExtensionContext | undefined;
  let runtime: UsageRuntime | undefined;
  let mounted: ReturnType<typeof mountUsage> | undefined;
  let storedTurn: number | undefined;
  let config = readUsageConfig({}, {}).value;
  let reloader: ReturnType<typeof makeConfigReloader> | undefined;
  let watchedFile: string | undefined;
  let paused = false, resumeNeeded = false;
  let warningSession: string | null | undefined, upgradeWarned = false;
  let pausing: Promise<void> | undefined, resuming: Promise<void> | undefined;
  const reload = guarded(() => reloader?.reload(), "config reload", message => {
    if (current?.hasUI) backgroundWarning(current, message, "usage");
    else current?.ui?.notify?.(message, "warning");
  });
  async function stop(strict = false): Promise<void> {
    if (watchedFile) unwatchFile(watchedFile, reload);
    watchedFile = undefined; reloader = undefined;
    mounted?.dispose(); mounted = undefined; storedTurn = undefined;
    const previous = runtime; runtime = undefined;
    if (strict) await previous?.quiesce(); else await previous?.stop();
  }
  function start(ctx: ExtensionContext): void {
    const project = () => {
      const resolved = resolveSessionRunProject(ctx.cwd, ctx.sessionManager?.getSessionId?.() ?? "", "read-only");
      return sessionStateProject(ctx.cwd, ctx.sessionManager?.getSessionId?.() ?? "", resolved);
    };
    config = readUsageConfig(controlConfig("get", project()) as Record<string, unknown>, {}).value;
    runtime = new UsageRuntime({ bundleUrl, child: false, admitted, sessionId: ctx.sessionManager?.getSessionId?.() ?? null, roots: resolveUsageRoots(), onSnapshot: snapshot => {
      if (!admitted()) return;
      if (!upgradeWarned && snapshot.errorCode === "usage-upgrade-required" && ctx.hasUI && isParentTui(ctx)) {
        upgradeWarned = true;
        backgroundWarning(ctx, "Usage data needs an upgrade. Run /doctor for safe steps.", "usage");
      }
      mounted?.refresh();
    } });
    runtime.start(config.counterPoll, config.calibration);
    mounted = mountUsage(pi, ctx, runtime, config, admitted);
    reloader = makeConfigReloader(project, merged => {
      if (!admitted()) return;
      const next = readUsageConfig(merged as Record<string, unknown>, {}).value;
      if (isDeepStrictEqual(config, next)) return;
      if (ctx.mode === "tui") mounted?.configure(next);
      else runtime?.configure(next.counterPoll, next.calibration);
      config = next;
    });
    watchedFile = join(paths.globalRoot, "config.json");
    // Config I/O is separate from rendering. This also catches edits in another parent.
    watchFile(watchedFile, { persistent: false, interval: 1000 }, reload);
  }
  pi.on("session_start", async (_event, ctx) => {
    if (process.env.PI_SUBAGENT_CHILD === "1") return;
    await stop();
    const id = ctx.sessionManager?.getSessionId?.() ?? null;
    if (warningSession !== id) { warningSession = id; upgradeWarned = false; }
    current = ctx;
    if (!paused && admitted()) start(ctx);
  });
  // The poller observes stored OAuth only. Check both boundaries without
  // resolving credentials. A runtime override can disappear before turn_end.
  function storedCopilot(ctx: ExtensionContext): boolean {
    try {
      if (ctx.model?.provider !== "github-copilot") return false;
      const status = ctx.modelRegistry.getProviderAuthStatus(ctx.model.provider);
      return status.configured && status.source === "stored" && ctx.modelRegistry.isUsingOAuth(ctx.model);
    } catch { return false; }
  }
  if (process.env.PI_SUBAGENT_CHILD !== "1") {
    pi.on("turn_start", (event, ctx) => {
      storedTurn = runtime && storedCopilot(ctx) ? event.turnIndex : undefined;
    });
    pi.on("turn_end", (event, ctx) => {
      const started = storedTurn; storedTurn = undefined;
      if (started === undefined || started !== event.turnIndex || event.message?.role !== "assistant"
        || event.message.provider !== "github-copilot" || typeof event.messageEntryId !== "string" || !storedCopilot(ctx)) return;
      runtime?.liveEntry(ctx.sessionManager?.getSessionId?.() ?? "", event.messageEntryId);
    });
  }
  pi.on("session_shutdown", async () => { current = undefined; resumeNeeded = false; await stop(); });
  const pause = (): Promise<void> => {
    if (pausing) return pausing;
    paused = true; resumeNeeded = Boolean(runtime);
    return pausing = stop(true);
  };
  const resume = (): Promise<void> => {
    if (resuming) return resuming;
    if (!paused) return Promise.resolve();
    const task = (async () => {
      await pausing;
      if (!admitted()) throw new Error("Session ownership is not available");
      try { if (resumeNeeded && current) start(current); }
      catch (error) { await stop(); throw error; }
      paused = false; resumeNeeded = false; pausing = undefined;
    })();
    resuming = task.finally(() => { resuming = undefined; });
    return resuming;
  };
  return { reload, pause, resume,
    snapshot() {
      const current = runtime?.snapshot();
      // Callers cannot partition their accumulated costs by payer.
      return current && { ...current, calibration: calibrationFallback(config.calibration) };
    },
    async readPanel(now, sessionId, budget) {
      const origin = runtime;
      if (!origin) return null;
      const before = origin.snapshot().counter;
      const value = await origin.readPanel(now, sessionId, before?.budgetBound === true ? budget : undefined);
      if (!value || runtime !== origin) return null;
      const { counter, errorCode } = origin.snapshot();
      if (errorCode || counter?.terminalEpoch === undefined || counter.terminalEpoch !== value.terminalEpoch) return null;
      const { terminalEpoch, ...panel } = value;
      Object.defineProperty(panel, PANEL_USAGE_BINDING, { value: {
        epoch: terminalEpoch,
        current: () => {
          if (runtime !== origin) return undefined;
          const snapshot = origin.snapshot();
          return snapshot.errorCode ? undefined : snapshot.counter?.terminalEpoch;
        },
      } });
      return panel;
    },
    doctor: async () => {
      const registry = current?.modelRegistry;
      if (process.env.PI_SUBAGENT_CHILD === "1") return { ok: true, lines: ["- usage worker: not started (child session)"] };
      const crashes = await Promise.all(["usage-server", "usage-server-failures"].map(dir => readUsageServerCrashDiagnostics(join(paths.globalRoot, dir))));
      const snapshot = runtime?.snapshot() ?? { health: null, counter: null, backfill: "pending" as const, reconciliation: null, errorCode: null };
      return usageDoctorLines(snapshot, config, { sourceErrors: snapshot.sourceErrorDiagnostics?.rows ?? [],
        truncated: snapshot.sourceErrorDiagnostics?.truncated ?? false, serverFailures: crashes.flatMap(crash => crash?.failures ?? []), now: Date.now(),
        dashboardAssets: await dashboardAssetsStatus(bundleUrl) }, registry);
    },
  };
}
