import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, statSync } from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";
import { basename, join } from "node:path";
import { Worker } from "node:worker_threads";
const require = createRequire(import.meta.url);
const [mode, bundle, root, shim] = process.argv.slice(2);
const startedAt = performance.now();
const phases = [];
const phase = (name, detail = {}) => {
  const event = { elapsedMs: Math.round(performance.now() - startedAt), name, ...detail };
  phases.push(event);
  if (phases.length > 160) phases.splice(40, 1);
  process.stderr.write(`[bundle-smoke] ${JSON.stringify(event)}\n`);
};
const stateEvidence = state => ({ backfill: state.backfill, calls: state.health?.calls, ingestRole: state.ingestRole, errorCode: state.errorCode });
const deadlineError = name => new Error(`${name}: ${JSON.stringify({ phases, snapshots: runtimes.map(runtime => stateEvidence(runtime.snapshot())) })}`);
phase("fixture-start");
const roots = { registryDb: join(root, "registry.db"), sessionsDir: join(root, "sessions"), ledgerFile: join(root, "usage.db"), authPath: join(root, "missing-auth.json"), leaseDir: join(root, "leases") };
// Trap actual main-thread fixture I/O and DB calls, not just file creation.
// The worker has a separate module realm, so its authorized backfill is untracked.
const accesses = [];
const sensitive = path => typeof path === "string" && [roots.sessionsDir, roots.registryDb, roots.ledgerFile, roots.authPath].some(prefix => path.startsWith(prefix));
const restores = [];
for (const [api, names] of [[fs, ["openSync", "readFileSync", "statSync", "existsSync", "mkdirSync"]], [fs.promises, ["open", "readFile", "stat", "readdir", "mkdir"]]]) {
  for (const name of names) {
    const original = api[name];
    api[name] = function(path, ...args) { if (sensitive(path)) accesses.push(`fs:${name}`); return original.call(this, path, ...args); };
    restores.push(() => { api[name] = original; });
  }
}
// Trap opens at the native constructor. Loading the wrapper or opening a
// positive-control database here would invalidate the fresh shim's proof.
const dlopen = process.dlopen;
process.dlopen = function (module, file, ...flags) {
  const result = Reflect.apply(dlopen, this, [module, file, ...flags]);
  if (basename(file) === "better_sqlite3.node") {
    const binding = module.exports, constructor = binding.Database;
    binding.Database = new Proxy(constructor, {
      construct(target, args, newTarget) {
        accesses.push("db:open");
        return Reflect.construct(target, args, newTarget);
      },
    });
    restores.push(() => { binding.Database = constructor; });
  }
  return result;
};
restores.push(() => { process.dlopen = dlopen; });
syncBuiltinESMExports();
const url = pathToFileURL(bundle);
let mod, Database;
try {
  if (mode === "shim") {
    const { discoverAndLoadExtensions } = await import("@earendil-works/pi-coding-agent");
    if (process.platform === "linux") {
      assert.doesNotMatch(fs.readFileSync("/proc/self/maps", "utf8"), /\/better_sqlite3\.node(?: \(deleted\))?$/m,
        "the fixture must not map SQLite before Pi loads the shim");
    }
    const loaded = await discoverAndLoadExtensions([shim], root, process.env.PI_CODING_AGENT_DIR);
    assert.deepEqual(loaded.errors, []);
    assert.equal(loaded.extensions.length, 1);
    assert(loaded.extensions[0].tools.has("spider"), "the shim must activate the actual Spider bundle");
    const stat = statSync(bundle, { bigint: true });
    url.searchParams.set("build", stat.mtimeNs.toString() + "-" + stat.size.toString());
  }
  phase("bundle-import-start");
  mod = await import(url.href);
  phase("bundle-import-end");
  assert.deepEqual(accesses, [], "import/registration touched fixture filesystem or SQLite on the main thread");
  // Run the positive controls with the traps still installed, after activation.
  fs.existsSync(roots.ledgerFile);
  Database = require("better-sqlite3");
  const control = new Database(":memory:");
  try { control.prepare("SELECT 1").get(); } finally { control.close(); }
  assert(accesses.includes("fs:existsSync") && accesses.includes("db:open"), "inert-import traps must be active");
} finally {
  for (const restore of restores.reverse()) restore();
  syncBuiltinESMExports();
}
assert.equal(typeof mod.default, "function");
assert.equal(existsSync(roots.ledgerFile), false, "import/registration must be inert");
assert.equal(typeof mod.UsageRuntime, "function", "packaged usage runtime missing");
assert.equal(fileURLToPath(mod.loadedBundle.url), bundle);
assert.equal(mod.loadedBundle.url, url.href, "use the loaded native bundle, not the shim or source URL");
if (mode === "oom") {
  let worker, exited;
  const runtime = new mod.UsageRuntime({ bundleUrl: mod.loadedBundle.url, roots, child: false, workerFactory: (_entry, options) => {
    worker = new Worker(new URL("./oom-worker.mjs", import.meta.url), { ...options, workerData: { ...options.workerData, fixtureBundle: mod.loadedBundle.url }, resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 4 } });
    exited = new Promise(resolve => worker.once("exit", resolve));
    return worker;
  } });
  const deadline = setTimeout(() => { throw new Error("OOM fixture deadline"); }, 10000);
  try {
    runtime.start(false);
    await new Promise(resolve => setTimeout(resolve, 0));
    await exited;
    assert.equal(runtime.snapshot().errorCode, "usage-worker-oom");
    assert.equal(existsSync(roots.ledgerFile), true, "OOM happened after the usage worker opened SQLite");
    const recovered = new Database(roots.ledgerFile);
    try { assert.equal(recovered.pragma("integrity_check", { simple: true }), "ok"); }
    finally { recovered.close(); }
    console.log(JSON.stringify({ mode, parentSurvived: true, ledgerSurvived: true, errorCode: runtime.snapshot().errorCode }));
  } finally { clearTimeout(deadline); await runtime.stop(); }
  process.exit(0);
}
const workers = [], runtimes = [], snapshots = [[], []], readers = new Set();
const fixtureCycleGate = mode === "contended" ? new Int32Array(new SharedArrayBuffer(8)) : undefined;
let lockWriter, lockDeadline, contentionSeen = false;
const releaseLock = () => {
  if (!lockWriter) return;
  lockWriter.exec("ROLLBACK"); lockWriter.close(); lockWriter = undefined;
  clearTimeout(lockDeadline);
  phase("writer-lock-released");
};
const factory = (entry, options) => {
  assert.equal(entry.href, mod.loadedBundle.url);
  const index = workers.length;
  phase("worker-create", { index });
  const worker = new Worker(entry, { ...options, workerData: { ...options.workerData, fixtureCycleGate }, execArgv: ["--import", new URL("./worker-probe.mjs", import.meta.url).href] });
  worker.on("online", () => phase("worker-online", { index }));
  worker.on("error", error => phase("worker-error", { index, code: error.code }));
  worker.on("exit", code => phase("worker-exit", { index, code }));
  worker.on("message", event => {
    if (event?.type === "fixture-source-read") readers.add(worker);
    if (event?.type === "fixture-phase") {
      const { type: _type, name, ...detail } = event;
      phase(name, { index, ...detail });
      if (name === "before-first-cycle") {
        lockWriter = new Database(roots.ledgerFile);
        assert.equal(lockWriter.prepare("SELECT owner FROM leases WHERE name='ingest'").get().owner, options.workerData.command.owner);
        lockWriter.exec("BEGIN IMMEDIATE");
        phase("writer-lock-held", { index });
        lockDeadline = setTimeout(releaseLock, 5000);
        Atomics.store(fixtureCycleGate, 1, 1); Atomics.notify(fixtureCycleGate, 1);
      }
    }
    if (event?.type === "error") {
      phase("worker-notice", { index, code: event.code });
      if (lockWriter && event.code === "usage-ingest-lease-busy") { contentionSeen = true; releaseLock(); }
    }
  });
  workers.push(worker);
  return worker;
};
const waiters = new Map();
const wait = (index, predicate) => new Promise((resolve, reject) => {
  phase("live-wait-start", { index });
  const deadline = setTimeout(() => { waiters.delete(index); reject(deadlineError("live snapshot deadline")); }, 10000);
  waiters.set(index, state => {
    if (state.errorCode) { clearTimeout(deadline); waiters.delete(index); reject(new Error(state.errorCode)); }
    else if (predicate(state)) { clearTimeout(deadline); waiters.delete(index); resolve(state); }
  });
});
try {
  // Both controllers start before either worker gets a chance to claim the lease.
  const ready = [];
  for (let i = 0; i < 2; i++) {
    let notify;
    const readyPromise = new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(deadlineError("backfill deadline")), 20000);
      notify = state => {
        phase("snapshot", { index: i, ...stateEvidence(state) });
        snapshots[i].push(state);
        waiters.get(i)?.(state);
        if (state.errorCode) { clearTimeout(deadline); reject(new Error(state.errorCode)); }
        else if (state.backfill === "complete" && state.health?.calls === 40) { clearTimeout(deadline); resolve(state); }
      };
    });
    const runtime = new mod.UsageRuntime({ bundleUrl: mod.loadedBundle.url, roots, child: false, workerFactory: factory, onSnapshot: notify });
    runtimes.push(runtime); ready.push(readyPromise); phase("runtime-start", { index: i }); runtime.start(false);
    assert.equal(workers.length, 0, "startup must defer resource creation");
  }
  const states = await Promise.all(ready);
  phase("backfill-ready");
  if (mode === "contended") assert.equal(contentionSeen, true, "the bundle must recover from a real busy lease renewal");
  assert.equal(states[0].counter.availability, "disabled");
  assert.equal(states[1].counter.availability, "disabled");
  assert.equal(readers.size, 1, "exactly one ingest owner reads/backfills transcripts");
  const db = new Database(roots.ledgerFile, { readonly: true });
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM calls").get().n, 40);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM leases WHERE name='ingest' AND owner IS NOT NULL").get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM leases WHERE name='counter'").get().n, 0);
  } finally { db.close(); }
  const owner = workers.findIndex(w => readers.has(w)), follower = 1 - owner;
  const invalidAt = Date.now();
  const missingReset = new Database(roots.ledgerFile);
  try { missingReset.prepare("INSERT INTO counter_snapshots(ts,account_login,credits_used,raw) VALUES (?,?,?,?)").run(invalidAt, "fixture-account", 3, "{}"); }
  finally { missingReset.close(); }
  const invalidReady = wait(follower, s => s.counter?.role === "follower" && s.counter?.lastSuccessAt === invalidAt);
  runtimes[follower].configure(true);
  const invalidState = await invalidReady;
  assert.equal(invalidState.counter.availability, "unavailable");
  assert.equal(invalidState.counter.latest, null);
  const writer = new Database(roots.ledgerFile);
  const resetDate = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);
  try { writer.prepare("INSERT INTO counter_snapshots(ts,account_login,credits_used,reset_date,raw) VALUES (?,?,?,?,?)").run(Date.now(), "fixture-account", 4, resetDate, JSON.stringify({ secret: "fixture-private" })); }
  finally { writer.close(); }
  const counterReady = wait(follower, s => s.counter?.availability === "available" && s.counter?.latest?.creditsUsed === 4);
  runtimes[follower].refresh();
  const counterState = await counterReady;
  assert.equal(counterState.counter.role, "follower");
  assert.deepEqual(counterState.counter.latest.raw, {});
  assert.equal(counterState.counter.latest.accountLogin, undefined);
  const check = new Database(roots.ledgerFile, { readonly: true });
  try { assert.equal(check.prepare("SELECT COUNT(*) AS n FROM leases WHERE name='counter'").get().n, 0); }
  finally { check.close(); }
  const disabled = wait(follower, s => s.counter?.availability === "disabled");
  runtimes[follower].configure(false); await disabled;
  const source = join(root, "sessions", "fixture", "session.jsonl");
  const append = id => appendFileSync(source, JSON.stringify({ type: "message", id, timestamp: "2026-10-04T12:01:00Z", message: { role: "assistant", provider: "github-copilot", model: "gpt-6.1-sol", usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 } } }) + "\n");
  append("live");
  let readyLive = wait(follower, s => s.health?.calls === 40);
  runtimes[follower].refresh(); await readyLive;
  assert.equal(readers.size, 1, "follower must not scan live sources");
  readyLive = wait(owner, s => s.health?.calls === 41);
  for (let i = 0; i < 100; i++) runtimes[owner].refresh();
  await readyLive;
  readyLive = wait(follower, s => s.health?.calls === 41);
  runtimes[follower].refresh(); await readyLive;
  await runtimes[owner].stop();
  append("takeover");
  readyLive = wait(follower, s => s.health?.calls === 42);
  runtimes[follower].refresh(); await readyLive;
  assert.equal(readers.size, 2, "follower takes over after ingest owner stops");
  await Promise.all(runtimes.map(r => r.stop()));
  assert(workers.every(w => w.threadId === -1), "no live fixture workers after shutdown");
  console.log(JSON.stringify({ mode, workers: workers.length, calls: 40, liveCalls: 42, ownerBackfills: 1, missingReset: true, readOnlyCounter: true, takeover: true, inertImport: true, stopped: true }));
} finally {
  releaseLock();
  phase("shutdown-start");
  await Promise.all(runtimes.map(r => r.stop()));
  await Promise.all(workers.map(w => w.terminate()));
}
