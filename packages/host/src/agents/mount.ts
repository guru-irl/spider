// packages/host/src/agents/mount.ts
// Production mount seam — wires actions + installAgentsUI. This function exists
// so tests can verify the complete production wiring (that actions are passed).
import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DockItems } from "@spider/ui";
import type { Db, ProjectInfo } from "@spider/db-core";
import { loadBuiltInRenderers } from "@spider/herdr/viewers/pi-loader";
import { resolvePiPackageRoot } from "../../../subagents/src/pi-spawn.js";
import { createInProcessRunTranscriptSource } from "../herdr/run-transcript.js";
import { supportsRunView } from "../run-view/search-guard.js";
import { installAgentsUI, type AgentsUIRegistration, type AgentsHostUi, type RunViewHost } from "./agents-ui";
import { createAgentActions } from "./actions";
import type { DecisionScreens } from "../decisions/screens";
import { controlConfig } from "../control.js";
import { sessionStateProject } from "../session-run-db.js";

interface HostPi {
  registerShortcut(key: string, opts: { description?: string; handler: (ctx: unknown) => void }): void;
  registerCommand?(name: string, def: { description?: string; handler: (ctx?: unknown) => void }): void;
}

const DOCK_ITEMS = Symbol.for("spider.dock-items.v1");
const processState = globalThis as typeof globalThis & { [DOCK_ITEMS]?: DockItems };

/** Pi replaces its extension runtime on /new, /resume and /fork. The store outlives that runtime. */
export function registerDockItems(pi: Pick<ExtensionAPI, "on"> & Partial<Pick<ExtensionAPI, "events">>): DockItems | undefined {
  const events = pi.events;
  if (!events) return;
  const items = processState[DOCK_ITEMS] ??= new DockItems();
  // The dock bridge is optional: an event bus that throws must not stop spider.
  const listen = (): (() => void) | undefined => {
    try { return events.on("spider:dock-item", payload => { items.update(payload); }); }
    catch { return undefined; }
  };
  let off = listen();
  pi.on("session_start", () => {
    off ??= listen();
    try { events.emit("spider:dock-sync", undefined); } catch { /* A publisher's failure stays its own. */ }
  });
  pi.on("session_shutdown", event => {
    off?.(); off = undefined;
    if ((event?.reason === "reload" || event?.reason === "quit") && processState[DOCK_ITEMS] === items) {
      delete processState[DOCK_ITEMS];
    }
  });
  return items;
}

export interface MountOpts {
  db: Db;
  sessionId: string;
  cwd: string;
  project?: ProjectInfo;
  registration?: AgentsUIRegistration;
  decisionDock?: Pick<DecisionScreens, "dockLinks" | "subscribe">;
  dockItems?: DockItems;
  formatRunCost?: import("@spider/ui").RunCostFormatter;
  modelName?: (model: string) => string | undefined;
  piVersion?: string;
  runView?: RunViewHost;
  ownerName?: string | null;
  modelContextWindow?: (model: string) => number | undefined;
  creditFactor?: () => number | null;
  admitted?: () => boolean;
  // Injectable for tests — defaults to real dispatch that calls into spider action handler
  dispatch?: (action: string, args: Record<string, unknown>) => Promise<unknown>;
}

/**
 * Mount the live agents UI with full production wiring (actions + dispatch).
 * Extension.ts calls this on session_start; tests inject dispatch to verify wiring.
 */
export function mountAgentsUI(
  pi: HostPi,
  ctx: { ui: AgentsHostUi },
  opts: MountOpts,
): () => void {
  if (opts.admitted?.() === false) return () => {};
  const { db, sessionId, cwd } = opts;
  const project = opts.project ? sessionStateProject(cwd, sessionId, opts.project) : cwd;
  const iconStyle = controlConfig("get", project, "ui.icons") === "nerd" ? "nerd" : "text";
  const owner = { sessionId, cwd, generation: randomUUID() };
  let active = true;
  const isCurrent = () => active && opts.admitted?.() !== false;
  const dispatch = opts.dispatch && (async (action: string, args: Record<string, unknown>) => {
    if (!isCurrent()) throw new Error("Session ownership is not available; run /spider roam doctor.");
    return opts.dispatch!(action, args);
  });

  let builtIn = opts.runView?.builtInRenderers;
  if (opts.runView && supportsRunView(opts.piVersion) && !builtIn) {
    void loadBuiltInRenderers(resolvePiPackageRoot() ?? null).then(renderers => { if (renderers && isCurrent()) builtIn = renderers; });
  }
  const dispose = installAgentsUI(pi, ctx, {
    db,
    sessionId,
    showFooter: controlConfig("get", project, "ui.footer") !== false,
    iconStyle,
    spiderGlyphs: controlConfig("get", project, "ui.spiderGlyphs") === true,
    registration: opts.registration,
    decisionDock: opts.decisionDock,
    dockItems: opts.dockItems,
    formatRunCost: opts.formatRunCost,
    modelName: opts.modelName,
    piVersion: opts.piVersion,
    actions: createAgentActions({ dispatch, steer: { db, sessionId, isCurrent } }),
    runView: opts.runView && { ...opts.runView, cwd, ownerName: opts.ownerName, isCurrent, builtInRenderers: name => builtIn?.(name),
      createSource: () => createInProcessRunTranscriptSource({ owner: () => isCurrent() ? owner : null,
        modelName: opts.modelName, modelContextWindow: opts.modelContextWindow, creditFactor: opts.creditFactor, iconStyle: () => iconStyle,
      }),
    },
  });
  return () => { active = false; dispose(); };
}
