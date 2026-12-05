import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getAgentDir, type ExtensionAPI, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { paths } from "@spider/db-core";
import { parseBuildId, type BuildIdentity } from "../../../scripts/build-id.mjs";
import { AUTO_RELOAD_ARG } from "./auto-reload-arg.js";
import type { LoadedBundle } from "./build-id.js";
import type { InteractiveReloadActivity } from "./reload-activity.js";
import { sessionHistory, type HistoryCursor } from "./session-history.js";

export interface ReloadActivity extends InteractiveReloadActivity {
  bashRunning(ctx: ExtensionContext): boolean;
  promptOpen(): boolean;
  promptDepth(): number;
}

function buildKey(identity: Readonly<BuildIdentity>): string {
  return `${identity.sha}${identity.dirty ? "-dirty" : ""}@${identity.builtAt} v${identity.version}`;
}

function readBuild(url: string, box = false): BuildIdentity | null {
  const file = new URL(url);
  const fd = box ? openBoxFile(file).fd : openSync(file, "r");
  try {
    const line = Buffer.alloc(4096);
    let used = 0;
    while (used < line.length && readSync(fd, line, used, 1, null) === 1) {
      if (line[used++] === 10) break;
    }
    if (used === line.length && line[used - 1] !== 10) return null;
    return parseBuildId(line.toString("utf8", 0, used));
  } finally {
    closeSync(fd);
  }
}

function readReadyBuild(url: string, box = false): BuildIdentity | null {
  const first = readBuild(url, box);
  if (!first) return null;
  const stampUrl = new URL(url);
  stampUrl.search = "";
  stampUrl.hash = "";
  stampUrl.pathname += ".ready";
  const stamp = readBuild(stampUrl.href, box);
  const current = readBuild(url, box);
  return stamp && current && buildKey(first) === buildKey(stamp) && buildKey(first) === buildKey(current) ? current : null;
}

type BoxBundle = { file: string; prefix: string };
type ReloadTarget = { key: string; identity: BuildIdentity };

function releasePrefix(release: string): string | undefined {
  if (!isAbsolute(release) || resolve(release) !== release) return;
  // Provision installs each archive under its SHA-256, inside one npm prefix.
  return /^(\/.+)\/spider-releases\/[a-f0-9]{64}\/node_modules\/@guru-irl\/spider$/.exec(release)?.[1];
}

function loadedBoxBundle(url: string): BoxBundle | undefined {
  const parsed = new URL(url);
  if (parsed.protocol !== "file:") return;
  const file = fileURLToPath(parsed);
  const release = dirname(dirname(file));
  const prefix = releasePrefix(release);
  if (prefix && file === join(release, "dist", "extension.js")) return { file, prefix };
}

function boxDirectory(path: string): boolean {
  if (!isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path) return false;
  const uid = process.getuid?.();
  if (uid === undefined) return false;
  // A private directory can protect descendants, but not a writable ancestor.
  const chain = [path];
  for (let parent = dirname(path); parent !== chain.at(-1); parent = dirname(parent)) chain.push(parent);
  let protectedPath = false;
  for (const component of chain.reverse()) {
    const stat = lstatSync(component);
    if (!stat.isDirectory() || (stat.uid !== uid && stat.uid !== 0) || (!protectedPath && (stat.mode & 0o022))) return false;
    if (stat.uid === uid && (stat.mode & 0o077) === 0) protectedPath = true;
  }
  return true;
}

function openBoxFile(path: string | URL, privateMode = false) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 ||
        (privateMode ? (stat.mode & 0o7777) !== 0o600 : (stat.mode & 0o7022) !== 0)) throw new Error("Unsafe box release file");
    return { fd, stat };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function readBoxText(file: string, limit: number): string | undefined {
  if (!boxDirectory(dirname(file))) return;
  const { fd, stat } = openBoxFile(file, true);
  try {
    if (stat.size > limit) return;
    const bytes = Buffer.alloc(stat.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const read = readSync(fd, bytes, count, bytes.length - count, count);
      if (!read) break;
      count += read;
    }
    const after = fstatSync(fd);
    if (count !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) return;
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, count));
  } finally {
    closeSync(fd);
  }
}

function boxKey(file: string, identity: Readonly<BuildIdentity>): string {
  return JSON.stringify([file, buildKey(identity)]);
}

function readBoxShim(loaded: BoxBundle): string | undefined {
  const shim = readBoxText(join(getAgentDir(), "extensions", "spider.ts"), 64 * 1024);
  if (!shim?.startsWith("// spider STABLE shim, generated from scripts/extension-shim.mjs.\n")) return;
  // Check the generated declaration without requiring the rest of the shim to match this release's template.
  const declarations = shim.split("\n").filter(line => line.startsWith("  const bundle = "));
  if (declarations.length !== 1 || !declarations[0].endsWith(";")) return;
  const file: unknown = JSON.parse(declarations[0].slice("  const bundle = ".length, -1));
  if (typeof file !== "string" || declarations[0] !== `  const bundle = ${JSON.stringify(file)};`) return;
  const release = dirname(dirname(file));
  if (releasePrefix(release) !== loaded.prefix || file !== join(release, "dist", "extension.js")) return;
  return file;
}

function readBoxTarget(loaded: BoxBundle): ReloadTarget | undefined {
  const pointer = readBoxText(join(paths.globalRoot, "roam", "active-release.json"), 4096);
  if (pointer === undefined) return;
  const release: unknown = JSON.parse(pointer);
  if (typeof release !== "string" || releasePrefix(release) !== loaded.prefix) return;
  const file = join(release, "dist", "extension.js");
  if (file === loaded.file || !boxDirectory(dirname(file))) return;
  if (readBoxShim(loaded) !== file) return;
  const identity = readReadyBuild(pathToFileURL(file).href, true);
  if (identity) return { key: boxKey(file, identity), identity };
}

type BashBaseline =
  | { kind: "stock"; entryIds: Set<string> }
  | { kind: "windowed"; manager: ExtensionContext["sessionManager"]; cursor: HistoryCursor }
  | { kind: "unknown" };
type PendingBash = { command: string; excluded: boolean; baseline: BashBaseline };

export function registerAutoReload(
  pi: ExtensionAPI,
  bundle: LoadedBundle,
  enabled: (cwd: string) => boolean,
  admitted: () => boolean,
  wouldInterrupt: (sessionId: string) => boolean,
  busy: () => boolean = () => false,
  interactive: InteractiveReloadActivity = { busy, commandActive: busy, overlayActive: () => false },
): { isAutomaticReload: () => boolean; activity: ReloadActivity } {
  let automaticReload = false;
  let promptDepth = 0;
  let pendingBash: PendingBash[] = [];
  const consumedBashResults = new Set<string>();
  const inspectBash = (ctx: ExtensionContext, consume: boolean): boolean => {
    if (!pendingBash.length) return false;
    const manager = ctx.sessionManager;
    const history = sessionHistory(manager);
    if (history.kind === "unknown") return true;
    const pending = pendingBash.slice();
    const matched = new Set<string>();
    const inspect = (entries: Iterable<SessionEntry>, afterStart: (item: PendingBash, id: string) => boolean) => {
      for (const entry of entries) {
        if (entry.type !== "message" || entry.message.role !== "bashExecution" ||
            consumedBashResults.has(entry.id) || matched.has(entry.id)) continue;
        const { command, excludeFromContext } = entry.message;
        const index = pending.findIndex(item => item.command === command && item.excluded === !!excludeFromContext && afterStart(item, entry.id));
        if (index >= 0) { pending.splice(index, 1); matched.add(entry.id); }
      }
    };
    if (history.kind === "stock") {
      inspect(manager.getEntries(), (item, id) => item.baseline.kind === "stock" && !item.baseline.entryIds.has(id));
    } else {
      const position = history.position();
      if (position.kind === "unknown") return true;
      const starts = new Map<PendingBash, number>();
      let fromOrdinal = position.value.nextOrdinal;
      for (const item of pending) {
        if (item.baseline.kind !== "windowed" || item.baseline.manager !== manager) continue;
        const { nextOrdinal, lastEntryId } = item.baseline.cursor;
        if (nextOrdinal >= position.value.nextOrdinal) continue;
        if (lastEntryId !== undefined) {
          const tail = history.ordinal(lastEntryId);
          if (tail.kind === "unknown" || tail.value !== nextOrdinal - 1) continue;
        }
        starts.set(item, nextOrdinal);
        fromOrdinal = Math.min(fromOrdinal, nextOrdinal);
      }
      if (starts.size === 0) return true;
      // A matching entry can be on another branch. Commit nothing until the
      // entire selected suffix has been read successfully.
      const read = history.entries({ fromOrdinal, select: [{ type: "message", role: "bashExecution" }] }, rows => inspect(rows, (item, id) => {
        const start = starts.get(item);
        if (start === undefined) return false;
        const ordinal = history.ordinal(id);
        if (ordinal.kind === "unknown" || ordinal.value === undefined) throw Error("Bash result ordinal is unavailable");
        return ordinal.value >= start;
      }));
      if (read.kind === "unknown") return true;
    }
    if (consume) {
      pendingBash = pending;
      for (const id of matched) consumedBashResults.add(id);
    }
    return pending.length > 0;
  };
  const activation = { isAutomaticReload: () => automaticReload, activity: {
    busy: () => interactive.busy(), commandActive: () => interactive.commandActive(), overlayActive: () => interactive.overlayActive(),
    bashRunning: (ctx: ExtensionContext) => inspectBash(ctx, false), promptOpen: () => promptDepth > 0, promptDepth: () => promptDepth,
  } };
  if (process.env.PI_SUBAGENT_CHILD === "1") return activation;
  // Rebuilt bundles have separate module instances, but the process survives reload.
  // Keep attempts in a versioned process-wide slot so an old build cannot loop.
  const key = Symbol.for("spider.auto-reload.v1");
  const global = globalThis as Record<symbol, unknown>;
  const shared = (global[key] ??= { attempted: new Set<string>() }) as {
    attempted: Set<string>;
    notice?: ReloadTarget;
    active?: { stop: () => void };
    box?: { loadedFile: string; attempted: Set<string>; retried?: Set<string> };
  };
  const box = loadedBoxBundle(bundle.url);
  const boxState = box ? (shared.box ??= { loadedFile: box.file, attempted: new Set<string>() }) : undefined;
  const attempted = boxState?.attempted ?? shared.attempted;
  const loadedKey = box ? boxKey(box.file, bundle.identity) : buildKey(bundle.identity);
  const readTarget = (): ReloadTarget | undefined => {
    if (box) return readBoxTarget(box);
    const identity = readReadyBuild(bundle.url);
    if (!identity) return;
    const key = buildKey(identity);
    if (key !== loadedKey) return { key, identity };
  };
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopInput: (() => void) | undefined;
  let previous: string | undefined;
  let pending: ReloadTarget & { token: string } | undefined;
  let lastActivity = Date.now();
  const activity = () => { lastActivity = Date.now(); };
  const eligible = (ctx: ExtensionContext) =>
    ctx.mode === "tui" && ctx.hasUI && process.env.PI_SUBAGENT_CHILD !== "1";
  const ready = (ctx: ExtensionContext, requireQuiet = true) => {
    try {
      // Pi's isIdle() is false while streaming or compacting.
      return eligible(ctx) && ctx.isIdle() && !ctx.hasPendingMessages() && promptDepth === 0 && !inspectBash(ctx, true) &&
        !ctx.ui.getEditorText().trim() && (!requireQuiet || Date.now() - lastActivity >= 20_000) &&
        admitted() && enabled(ctx.cwd) && !busy() && !wouldInterrupt(ctx.sessionManager.getSessionId());
    } catch { return false; }
  };
  const stop = () => {
    clearInterval(timer); timer = undefined;
    stopInput?.(); stopInput = undefined;
    previous = undefined;
    pending = undefined;
    promptDepth = 0;
    pendingBash.length = 0;
    consumedBashResults.clear();
    if (shared.active === owner) shared.active = undefined;
  };
  const owner = { stop };
  pi.registerCommand("spider-reload", {
    description: "Reload spider when the session is idle",
    handler: async (args, ctx) => {
      const internal = args.trim().startsWith(AUTO_RELOAD_ARG);
      const target = internal ? pending : undefined;
      // A manual command must not consume a queued automatic attempt. Stale
      // internal messages are never treated as manual reloads.
      if (internal && (!target || args.trim() !== `${AUTO_RELOAD_ARG}${target.token}`)) return;
      if (internal) pending = undefined;
      if (!ready(ctx, !!target)) {
        if (!target && ctx.hasUI) ctx.ui.notify("Wait for the session to become idle before reloading.", "info");
        return;
      }
      if (target) {
        try {
          if (readTarget()?.key !== target.key) { previous = undefined; return; }
        } catch { previous = undefined; return; }
        if (attempted.has(target.key)) return;
        attempted.add(target.key);
        shared.notice = target;
      }
      try {
        automaticReload = !!target;
        await ctx.reload();
      } finally {
        automaticReload = false;
        // Reload invalidates ctx; only the process-wide marker is safe to touch here.
        if (target && shared.notice === target) shared.notice = undefined;
      }
    },
  });
  // Pi reports extension prompts, but not built-in selectors such as /model or /tree.
  pi.on("ui_prompt_start", () => { promptDepth++; });
  pi.on("ui_prompt_end", () => { promptDepth = Math.max(0, promptDepth - 1); });
  pi.on("user_bash", (event, ctx) => {
    let baseline: BashBaseline = { kind: "unknown" };
    const manager = ctx.sessionManager;
    const history = sessionHistory(manager);
    if (history.kind === "stock") {
      try { baseline = { kind: "stock", entryIds: new Set(manager.getEntries().map(entry => entry.id)) }; }
      catch { /* Fail closed if history is unavailable. */ }
    } else if (history.kind === "windowed") {
      const position = history.position();
      if (position.kind === "known") baseline = { kind: "windowed", manager, cursor: position.value };
    }
    // Pi emits no completion event. A launch error with no result leaves reload blocked.
    pendingBash.push({ command: event.command, excluded: event.excludeFromContext, baseline });
  });
  pi.on("turn_end", activity);
  pi.on("agent_start", activity);
  pi.on("agent_end", activity);
  pi.on("input", activity);
  pi.on("message_end", activity);
  pi.on("session_before_compact", activity);
  pi.on("session_compact", activity);
  pi.on("session_compact_failed", activity);
  pi.on("session_start", (event, ctx) => {
    stop();
    shared.active?.stop();
    activity();
    // A different file is not proof of success when the automatic target was missed.
    const failedTarget = event.reason === "reload" && shared.notice !== undefined && loadedKey !== shared.notice.key;
    if (box && boxState && boxState.loadedFile !== box.file) {
      boxState.loadedFile = box.file;
      if (!failedTarget) { attempted.clear(); boxState.retried?.clear(); }
    } else if (box && boxState && event.reason === "reload" && !failedTarget) {
      try {
        const declared = readBoxShim(box);
        if (declared !== undefined) {
          for (const key of attempted) {
            const [file] = JSON.parse(key) as [string, string];
            if (file !== declared && !boxState.retried?.has(key)) attempted.delete(key);
          }
        }
      } catch { /* Leave attempts blocked when the shim cannot be validated. */ }
    }
    if (event.reason === "reload" && shared.notice) {
      const notice = shared.notice;
      shared.notice = undefined;
      if (box && boxState && failedTarget && attempted.has(notice.key) && !boxState.retried?.has(notice.key)) {
        try {
          // Do not reopen an attempt if the shim cannot be validated.
          if (readBoxShim(box) !== undefined) {
            (boxState.retried ??= new Set<string>()).add(notice.key);
            attempted.delete(notice.key);
          }
        } catch { /* Leave attempts blocked when the shim cannot be validated. */ }
      }
      if (eligible(ctx) && loadedKey === notice.key) {
        ctx.ui.notify(`Spider updated to ${notice.identity.sha.slice(0, 7)}.`, "info");
      }
    }
    // A direct or old-shim import cannot replace its cached module on reload.
    if (!eligible(ctx) || !new URL(bundle.url).searchParams.get("build")) return;
    shared.active = owner;
    stopInput = ctx.ui.onTerminalInput?.(() => { activity(); return undefined; });
    timer = setInterval(() => {
      try {
        if (!admitted() || !enabled(ctx.cwd)) { previous = undefined; return; }
        const target = readTarget();
        if (!target) { previous = undefined; return; }
        const { key } = target;
        const confirmed = key === previous;
        previous = key;
        if (confirmed && !attempted.has(key) && !pending && ready(ctx)) {
          pending = { ...target, token: randomUUID() };
          try { pi.sendUserMessage(`/spider-reload ${AUTO_RELOAD_ARG}${pending.token}`, { expandPromptTemplates: true }); }
          catch { pending = undefined; }
        }
      } catch { previous = undefined; }
    }, 30_000).unref();
  });
  pi.on("session_shutdown", stop);
  return activation;
}
