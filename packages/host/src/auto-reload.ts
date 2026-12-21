import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { paths, preflightNativeReload } from "@spider/db-core";
import { admitDeploy, deployGeneration as readPauseGeneration, deployPause as readPause, withDeployAdmission } from "@spider/roam/deploy-admission";
import { parseBuildId, type BuildIdentity } from "../../../scripts/build-id.mjs";
import { AUTO_RELOAD_ARG } from "./auto-reload-arg.js";
import type { LoadedBundle } from "./build-id.js";
import type { InteractiveReloadActivity } from "./reload-activity.js";
import { sessionHistory, type HistoryCursor } from "./session-history.js";
import { backgroundWarning } from "./warnings/index.js";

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
    if ((box || used === line.length) && line[used - 1] !== 10) return null;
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
export type PendingBoxUpdate = Readonly<{ release: string; digest: string; key: string; identity: Readonly<BuildIdentity> }>;
type BoxObservation = { kind: "same" } | { kind: "different"; target: PendingBoxUpdate } | { kind: "unverified" };
const restartNotice = "Spider update ready. Restart required.";
const unverifiedSqliteNotice = "Spider could not verify its SQLite library. Restart Pi.";

function releaseLayout(release: string): { prefix: string; digest: string } | undefined {
  if (!isAbsolute(release) || resolve(release) !== release) return;
  // Provision installs each archive under its SHA-256, inside one npm prefix.
  const match = /^(\/.+)\/spider-releases\/([a-f0-9]{64})\/node_modules\/@guru-irl\/spider$/.exec(release);
  if (match) return { prefix: match[1], digest: match[2] };
}

function loadedBoxBundle(url: string): BoxBundle | undefined {
  const parsed = new URL(url);
  if (parsed.protocol !== "file:") return;
  const file = fileURLToPath(parsed);
  const release = dirname(dirname(file));
  const prefix = releaseLayout(release)?.prefix;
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
  if (releaseLayout(release)?.prefix !== loaded.prefix || file !== join(release, "dist", "extension.js")) return;
  return file;
}

function readBoxObservation(loaded: BoxBundle, loadedKey: string): BoxObservation {
  const unverified = { kind: "unverified" } as const;
  try {
    const pointerFile = join(paths.globalRoot, "roam", "active-release.json");
    const pointer = readBoxText(pointerFile, 4096);
    if (pointer === undefined) return unverified;
    const release: unknown = JSON.parse(pointer);
    if (typeof release !== "string") return unverified;
    const layout = releaseLayout(release);
    if (layout?.prefix !== loaded.prefix) return unverified;
    const file = join(release, "dist", "extension.js");
    if (!boxDirectory(dirname(file)) || readBoxShim(loaded) !== file) return unverified;
    const identity = readReadyBuild(pathToFileURL(file).href, true);
    if (!identity || readBoxShim(loaded) !== file || readBoxText(pointerFile, 4096) !== pointer) return unverified;
    const key = boxKey(file, identity);
    if (file === loaded.file) return key === loadedKey ? { kind: "same" } : unverified;
    return { kind: "different", target: Object.freeze({ release, digest: layout.digest, key, identity: Object.freeze(identity) }) };
  } catch { return unverified; }
}

type BashBaseline =
  | { kind: "stock"; entryIds: Set<string> }
  | { kind: "windowed"; manager: ExtensionContext["sessionManager"]; cursor: HistoryCursor }
  | { kind: "unknown" };
type PendingBash = { command: string; excluded: boolean; baseline: BashBaseline; startedAt: number };
const BASH_PENDING_LIMIT_MS = 30 * 60_000;
type BashReloadHandoff = {
  sessionId: string; pending: PendingBash[]; movePending: PendingBash[]; consumed: Set<string>; moveConsumed: Set<string>;
};
const bashHandoffKey = Symbol.for("spider.auto-reload.bash-handoff.v1");
// Presence shares the move fence's exact transcript matching, without the reload timeout.
const bashProbeKey = Symbol.for("spider.herdr.bash-probe.v1");
const reloadHost = globalThis as typeof globalThis & {
  [bashProbeKey]?: WeakMap<ExtensionContext["sessionManager"], (ctx: ExtensionContext) => boolean>;
  [bashHandoffKey]?: WeakMap<ExtensionContext["sessionManager"], BashReloadHandoff>;
};

export function registerAutoReload(
  pi: ExtensionAPI,
  bundle: LoadedBundle,
  enabled: (cwd: string) => boolean,
  admitted: () => boolean,
  wouldInterrupt: (sessionId: string) => boolean,
  busy: () => boolean = () => false,
  interactive: InteractiveReloadActivity = { busy, commandActive: busy, overlayActive: () => false },
  preflight: typeof preflightNativeReload = preflightNativeReload,
): { isAutomaticReload: () => boolean; activity: ReloadActivity; pendingBoxUpdate: () => PendingBoxUpdate | undefined } {
  let automaticReload = false;
  let pendingBox: PendingBoxUpdate | undefined;
  let previous: string | undefined;
  let pending: ReloadTarget & { token: string; generation: number } | undefined;
  let nativeRefusal: { key: string; unchanged: () => boolean } | undefined;
  let observedGeneration: number | undefined;
  const invalidateForPause = () => { previous = undefined; pendingBox = undefined; pending = undefined; nativeRefusal = undefined; observedGeneration = undefined; };
  let promptDepth = 0;
  let pendingBash: PendingBash[] = [], movePendingBash: PendingBash[] = [];
  const consumedBashResults = new Set<string>(), consumedMoveBashResults = new Set<string>();
  const warnBash = (ctx: ExtensionContext, text: string) => {
    if (ctx.hasUI) backgroundWarning(ctx, text, "auto-reload");
    else process.stderr.write(text + "\n");
  };
  const inspectBash = (ctx: ExtensionContext, consume: boolean, move = false): boolean => {
    if (!move && pendingBash.length) {
      const retained = pendingBash.filter(item => Date.now() - item.startedAt < BASH_PENDING_LIMIT_MS);
      if (retained.length !== pendingBash.length) {
        pendingBash = retained;
        warnBash(ctx, "Bash result still missing after 30 minutes; reload will no longer wait for it.");
      }
    }
    const outstanding = move ? movePendingBash : pendingBash;
    const consumed = move ? consumedMoveBashResults : consumedBashResults;
    if (!outstanding.length) return false;
    const manager = ctx.sessionManager;
    const history = sessionHistory(manager);
    if (history.kind === "unknown") return true;
    const pending = outstanding.slice();
    const matched = new Set<string>();
    const inspect = (entries: Iterable<SessionEntry>, afterStart: (item: PendingBash, id: string) => boolean) => {
      for (const entry of entries) {
        if (entry.type !== "message" || entry.message.role !== "bashExecution" ||
            consumed.has(entry.id) || matched.has(entry.id)) continue;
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
      if (move) movePendingBash = pending; else pendingBash = pending;
      for (const id of matched) consumed.add(id);
    }
    return pending.length > 0;
  };
  const bashMayRun = (ctx: ExtensionContext) => {
    try { return inspectBash(ctx, false, true); } catch { return movePendingBash.length > 0; }
  };
  const reloadBashRunning = (ctx: ExtensionContext) => {
    // Consume completed move evidence here, never in a move inspection.
    inspectBash(ctx, true, true);
    return inspectBash(ctx, true);
  };
  // The idle restart workflow will read this target and revalidate it before acting.
  const activation = { isAutomaticReload: () => automaticReload, pendingBoxUpdate: () => {
    const generation = readPauseGeneration(paths.globalRoot);
    if (readPause(paths.globalRoot) !== null || !admitDeploy(paths.globalRoot, 'work') || generation === null || (observedGeneration !== undefined && generation !== observedGeneration)) invalidateForPause();
    return pendingBox;
  }, activity: {
    busy: () => interactive.busy(), commandActive: () => interactive.commandActive(), overlayActive: () => interactive.overlayActive(),
    bashRunning: (ctx: ExtensionContext) => inspectBash(ctx, false, true), promptOpen: () => promptDepth > 0, promptDepth: () => promptDepth,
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
    boxNotices?: { loadedKey: string; announced: Set<string> };
    nativeNotices?: Set<string>;
  };
  const box = loadedBoxBundle(bundle.url);
  const { attempted } = shared;
  const loadedKey = box ? boxKey(box.file, bundle.identity) : buildKey(bundle.identity);
  // A rebind of A is not evidence that the installation rolled back to A.
  if (box && shared.boxNotices?.loadedKey !== loadedKey) shared.boxNotices = { loadedKey, announced: new Set() };
  const announced = box ? shared.boxNotices?.announced : undefined;
  const readTarget = (): ReloadTarget | undefined => {
    const identity = readReadyBuild(bundle.url);
    if (!identity) return;
    const key = buildKey(identity);
    if (key !== loadedKey) return { key, identity };
  };
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopInput: (() => void) | undefined;
  let generation = 0;
  let lastActivity = Date.now();
  const activity = () => { lastActivity = Date.now(); };
  const eligible = (ctx: ExtensionContext) =>
    ctx.mode === "tui" && ctx.hasUI && process.env.PI_SUBAGENT_CHILD !== "1";
  const eligibleAdmission = () => {
    try { return admitted() && admitDeploy(paths.globalRoot, 'work'); } catch { return false; }
  };
  const ready = (ctx: ExtensionContext, requireQuiet = true, requireEnabled = true, checkBash = true) => {
    try {
      // Pi's isIdle() is false while streaming or compacting.
      return eligible(ctx) && ctx.isIdle() && !ctx.hasPendingMessages() && promptDepth === 0 && (!checkBash || !reloadBashRunning(ctx)) &&
        !ctx.ui.getEditorText().trim() && (!requireQuiet || Date.now() - lastActivity >= 20_000) &&
        eligibleAdmission() && (!requireEnabled || enabled(ctx.cwd)) && !busy() && !wouldInterrupt(ctx.sessionManager.getSessionId());
    } catch { return false; }
  };
  const clearBoxObservation = (verifiedRollback = false) => {
    previous = undefined;
    pendingBox = undefined;
    if (verifiedRollback) announced?.clear();
  };
  const reportBoxUpdate = (ctx: ExtensionContext, target: PendingBoxUpdate, manual = false) => {
    const generation = readPauseGeneration(paths.globalRoot);
    if (readPause(paths.globalRoot) !== null || !admitDeploy(paths.globalRoot, 'work') || generation === null) { invalidateForPause(); return; }
    if (observedGeneration !== undefined && observedGeneration !== generation) { invalidateForPause(); return; }
    observedGeneration = generation;
    pendingBox = target;
    if (manual || !announced?.has(target.key)) {
      announced?.add(target.key);
      ctx.ui.notify(restartNotice, "info");
    }
  };
  const nativeReady = (ctx: ExtensionContext, expected?: string, update?: ReloadTarget, automatic = false): boolean => {
    if (automatic) nativeRefusal = undefined;
    try {
      const check = preflight(expected);
      if (check.kind === "ok") return true;
      if (automatic && update && check.unchanged) nativeRefusal = { key: update.key, unchanged: check.unchanged };
    } catch { /* No proof means restart instead of shutdown. */ }
    if (automatic && update) {
      const notices = shared.nativeNotices ??= new Set();
      if (notices.has(update.key)) return false;
      notices.add(update.key);
    }
    ctx.ui.notify(update ? restartNotice : unverifiedSqliteNotice, "info");
    return false;
  };
  const stop = () => {
    generation++;
    clearInterval(timer); timer = undefined;
    stopInput?.(); stopInput = undefined;
    clearBoxObservation();
    pending = undefined;
    nativeRefusal = undefined;
    promptDepth = 0;
    pendingBash.length = 0; movePendingBash.length = 0;
    consumedBashResults.clear(); consumedMoveBashResults.clear();
    if (shared.active === owner) shared.active = undefined;
  };
  const owner = { stop };
  const executeReload = async (args: string, ctx: ExtensionCommandContext) => {
      const internal = args.trim().startsWith(AUTO_RELOAD_ARG);
      if (box) {
        if (internal) return;
        let observation = readBoxObservation(box, loadedKey);
        if (observation.kind === "same") {
          clearBoxObservation(true);
          if (!ready(ctx, false, false, false)) {
            if (ctx.hasUI) ctx.ui.notify("Wait for the session to become idle before reloading.", "info");
            return;
          }
          // The release can change on disk while Pi checks that the session is idle.
          observation = readBoxObservation(box, loadedKey);
        }
        if (observation.kind === "same") {
          if (nativeReady(ctx, box.file)) {
            if (bashMayRun(ctx)) ctx.ui.notify("A bash command may still be running; its result may be lost on reload.", "warning");
            await ctx.reload();
          }
        } else if (observation.kind === "different") {
          // A manual observation never counts as the first of the two polls.
          if (previous !== observation.target.key) previous = undefined;
          if (eligible(ctx) && eligibleAdmission()) reportBoxUpdate(ctx, observation.target, true);
          else {
            clearBoxObservation();
            if (ctx.hasUI) ctx.ui.notify(restartNotice, "info");
          }
        } else {
          clearBoxObservation();
          if (ctx.hasUI) ctx.ui.notify("Could not verify the installed Spider release.", "warning");
        }
        return;
      }
      const target = internal ? pending : undefined;
      // A manual command must not consume a queued automatic attempt. Stale
      // internal messages are never treated as manual reloads.
      if (internal && (!target || args.trim() !== `${AUTO_RELOAD_ARG}${target.token}`)) return;
      if (internal) pending = undefined;
      if (!ready(ctx, !!target, true, internal)) {
        if (!target && ctx.hasUI) ctx.ui.notify("Wait for the session to become idle before reloading.", "info");
        return;
      }
      if (target) {
        if (readPauseGeneration(paths.globalRoot) !== target.generation) { previous = undefined; return; }
        try {
          if (readTarget()?.key !== target.key) { previous = undefined; return; }
        } catch { previous = undefined; return; }
        if (attempted.has(target.key)) return;
      }
      let update: ReloadTarget | undefined = target;
      if (!internal) {
        try { update = readTarget(); } catch { /* No verified update to announce. */ }
      }
      if (!nativeReady(ctx, target ? fileURLToPath(bundle.url) : undefined, update, internal)) return;
      if (!internal && bashMayRun(ctx)) ctx.ui.notify("A bash command may still be running; its result may be lost on reload.", "warning");
      if (target) {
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
  };
  pi.registerCommand("spider-reload", {
    description: "Reload spider when the session is idle",
    handler: async (args, ctx) => {
      const manual = !args.trim().startsWith(AUTO_RELOAD_ARG);
      const refused = () => { if (manual && ctx.hasUI) ctx.ui.notify("Reload unavailable during maintenance.", "info"); };
      if (readPause(paths.globalRoot) !== null || !admitDeploy(paths.globalRoot, 'work')) { invalidateForPause(); refused(); return; }
      const issuedPause = readPauseGeneration(paths.globalRoot);
      if (issuedPause === null) { invalidateForPause(); refused(); return; }
      const issued = generation;
      let executing = false;
      try {
        const started = await withDeployAdmission(paths.globalRoot, async () => {
          if (issued !== generation) { refused(); return; }
          if (readPauseGeneration(paths.globalRoot) !== issuedPause || !admitDeploy(paths.globalRoot, 'work')) { invalidateForPause(); refused(); return; }
          executing = true;
          // Start under admission, but let the new extension reacquire it.
          const completion = executeReload(args, ctx);
          void completion.catch(() => {}); // May reject before lock cleanup finishes.
          return { completion };
        });
        await started?.completion;
      } catch (error) {
        if (executing) throw error;
        if (issued === generation) invalidateForPause();
        refused();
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
    // Only a matching result clears the move fence. Automatic reload also has an age limit.
    const pending = { command: event.command, excluded: event.excludeFromContext, baseline, startedAt: Date.now() };
    pendingBash.push(pending); movePendingBash.push(pending);
    (reloadHost[bashProbeKey] ??= new WeakMap()).set(manager, bashMayRun);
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
    if (event.reason === "reload" && reloadHost[bashHandoffKey] && ctx?.sessionManager) {
      const manager = ctx.sessionManager;
      const handoff = reloadHost[bashHandoffKey].get(manager);
      reloadHost[bashHandoffKey].delete(manager);
      if (handoff?.sessionId === manager.getSessionId()) {
        pendingBash = handoff.pending; movePendingBash = handoff.movePending;
        (reloadHost[bashProbeKey] ??= new WeakMap()).set(manager, bashMayRun);
        for (const id of handoff.consumed) consumedBashResults.add(id);
        for (const id of handoff.moveConsumed) consumedMoveBashResults.add(id);
      }
    }
    activity();
    if (!box && event.reason === "reload" && shared.notice) {
      const notice = shared.notice;
      shared.notice = undefined;
      if (readPause(paths.globalRoot) === null && readPauseGeneration(paths.globalRoot) !== null && eligible(ctx) && loadedKey === notice.key) {
        ctx.ui.notify(`Spider updated to ${notice.identity.sha.slice(0, 7)}.`, "info");
      }
    }
    // A direct or old-shim import cannot replace its cached module on reload.
    if (!eligible(ctx) || !new URL(bundle.url).searchParams.get("build")) return;
    shared.active = owner;
    if (!box) stopInput = ctx.ui.onTerminalInput?.(() => { activity(); return undefined; });
    timer = setInterval(() => {
      try {
        if (readPause(paths.globalRoot) !== null || !admitDeploy(paths.globalRoot, 'work')) { invalidateForPause(); return; }
        const generation = readPauseGeneration(paths.globalRoot);
        if (generation === null) { invalidateForPause(); return; }
        if ((pending && pending.generation !== generation) || (observedGeneration !== undefined && observedGeneration !== generation)) invalidateForPause();
        observedGeneration = generation;
        if (!eligibleAdmission() || !enabled(ctx.cwd)) { clearBoxObservation(); return; }
        if (box) {
          const observation = readBoxObservation(box, loadedKey);
          if (observation.kind !== "different") { clearBoxObservation(observation.kind === "same"); return; }
          const { target } = observation;
          if (pendingBox?.key !== target.key) pendingBox = undefined;
          const confirmed = target.key === previous;
          previous = target.key;
          if (confirmed) reportBoxUpdate(ctx, target);
          return;
        }
        const target = readTarget();
        if (!target) { previous = undefined; nativeRefusal = undefined; return; }
        const { key } = target;
        const confirmed = key === previous;
        previous = key;
        if (nativeRefusal?.key !== key) nativeRefusal = undefined;
        if (confirmed && !attempted.has(key) && !pending && ready(ctx) && !nativeRefusal?.unchanged() &&
            nativeReady(ctx, fileURLToPath(bundle.url), target, true)) {
          if (readPause(paths.globalRoot) !== null || readPauseGeneration(paths.globalRoot) !== generation) { invalidateForPause(); return; }
          pending = { ...target, token: randomUUID(), generation };
          try { pi.sendUserMessage(`/spider-reload ${AUTO_RELOAD_ARG}${pending.token}`, { expandPromptTemplates: true }); }
          catch { pending = undefined; }
        }
      } catch { clearBoxObservation(); }
    }, 30_000).unref();
  });
  pi.on("session_shutdown", (event, ctx) => {
    try {
      if (ctx?.sessionManager) reloadHost[bashProbeKey]?.delete(ctx.sessionManager);
      if (event?.reason !== "reload" || !movePendingBash.length || !ctx?.sessionManager) return;
      // Pi keeps the manager (and any running shell) when replacing the extension runner.
      const manager = ctx.sessionManager;
      (reloadHost[bashHandoffKey] ??= new WeakMap()).set(manager, {
        sessionId: manager.getSessionId(), pending: pendingBash.slice(), movePending: movePendingBash.slice(),
        consumed: new Set(consumedBashResults), moveConsumed: new Set(consumedMoveBashResults),
      });
    } finally { stop(); }
  });
  return activation;
}
