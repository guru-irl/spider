import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import * as processIdentity from "../../../subagents/src/process-identity";
import * as registry from "@spider/herdr/sessions/registry";
import { LedgerUpgradeHold } from "@spider/db-core/roam/upgrade-state";
import { main } from "../cli";
import * as productionHub from "../production-hub";
import { beginPause, endPause } from "../maintenance";
import { serviceFailure, startMaintenanceHub } from "../maintenance-hub";

const run = "a1111111-1111-4111-8111-111111111111";
function fixture(): string {
  const scratch = join(realpathSync(process.cwd()), ".spider", "scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "maintenance-hub-"));
  mkdirSync(join(root, "roam"), { mode: 0o700 });
  writeFileSync(join(root, "roam", "config.json"), "{}", { mode: 0o600 });
  onTestFinished(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
  vi.spyOn(processIdentity, "processStartTime").mockReturnValue("fixture-start");
  vi.spyOn(process, "kill").mockImplementation(() => true);
  vi.stubEnv("SPIDER_GLOBAL_ROOT", root);
  return root;
}

it.each(["hub", "hub-v0"])("does not initialize the %s during a pause", async command => {
  const root = fixture();
  await beginPause(root, run);
  let opens = 0, recoveries = 0, syncStarts = 0;
  const start = async () => {
    opens++; recoveries++; syncStarts++;
    return { stop: async () => {} };
  };
  vi.spyOn(productionHub, "startProductionHub").mockImplementation(start as typeof productionHub.startProductionHub);
  const errors: string[] = [];
  const result = main(["roam", command], { out() {}, err(text) { errors.push(text); } }, { v0: { hub: start } });
  setImmediate(() => process.emit("SIGTERM"));
  expect(await result).toBe(0);
  expect([opens, recoveries, syncStarts]).toEqual([0, 0, 0]);
  expect(errors.join("")).toMatch(/parked.*maintenance/i);
});

it.each(["hub", "hub-v0"])("starts one fresh %s and drains a signal received during initialization", async command => {
  fixture();
  let starts = 0, stops = 0;
  const start = async () => {
    starts++;
    process.emit("SIGTERM");
    return { stop: async () => { stops++; } };
  };
  vi.spyOn(productionHub, "startProductionHub").mockImplementation(start as typeof productionHub.startProductionHub);
  expect(await main(["roam", command], { out() {}, err() {} }, { v0: { hub: start } })).toBe(0);
  expect([starts, stops]).toEqual([1, 1]);
});

it.each(["hub", "hub-v0"])("reports a failed %s initialization", async command => {
  fixture();
  const cause = Object.assign(new Error("lock unavailable"), { code: "lock-owner-uncertain" });
  const failure = Object.assign(new Error("fixture startup error", { cause }), { name: "LedgerUpgradeHold", code: "SQLITE_BUSY" });
  const start = async () => { throw failure; };
  const errors: string[] = [];
  vi.spyOn(productionHub, "startProductionHub").mockImplementation(start as typeof productionHub.startProductionHub);
  expect(await main(["roam", command], { out() {}, err(text) { errors.push(text); } }, { v0: { hub: start } })).toBe(1);
  expect(errors.join("")).toContain("LedgerUpgradeHold");
  expect(errors.join("")).toContain("SQLITE_BUSY");
  expect(errors.join("")).toContain("lock-owner-uncertain");
  expect(errors.join("")).not.toContain(" at ");
});

it("identifies the store and action in a migration hold", async () => {
  fixture();
  const errors: string[] = [];
  const start = async () => { throw new LedgerUpgradeHold({ code: "migration-required", machine: "private.invalid", store: "/private/store", root: null, needs: "Inspect the store." }); };
  expect(await main(["roam", "hub-v0"], { out() {}, err(text) { errors.push(text); } }, { v0: { hub: start } })).toBe(1);
  expect(errors.join("")).toContain("LedgerUpgradeHold");
  expect(errors.join("")).toContain("migration-required");
  expect(errors.join("")).toContain("Ledger migration required for /private/store: Inspect the store.");
});

it("does not log secrets from a startup failure", async () => {
  fixture();
  const errors: string[] = [];
  const start = async () => { throw new Error("token=supersecret /private/path Bearer abcsecret"); };
  expect(await main(["roam", "hub-v0"], { out() {}, err(text) { errors.push(text); } }, { v0: { hub: start } })).toBe(1);
  expect(errors.join("")).not.toMatch(/supersecret|abcsecret/);
});

it("scrubs tokens in all error fields, preserves useful text, and bounds causes", () => {
  const secret = 'ghp_' + 'z'.repeat(24);
  const tail = new Error('fifth cause');
  const fourth = new Error('fourth cause', { cause: tail });
  const third = new Error('third cause', { cause: fourth });
  const second = Object.assign(new Error(`path /fixture/store ${secret}`, { cause: third }), { code: `CUSTOM ${secret}` });
  const first = Object.assign(new Error(`first\nmessage ${secret} ` + 'x'.repeat(400), { cause: second }), { name: `Custom ${secret}` });
  const output = serviceFailure(first);
  expect(output).not.toContain(secret);
  expect(output).not.toContain('\n');
  expect(output).toContain('/fixture/store');
  expect(output).toContain('fourth cause');
  expect(output).not.toContain('fifth cause');
  expect(output).not.toContain('x'.repeat(301));
});

it("retains the cause when reading admission fails", async () => {
  const root = fixture();
  writeFileSync(join(root, 'roam', 'deploy-admission.json'), '{', { mode: 0o600 });
  await expect(startMaintenanceHub(root, async () => ({ stop: async () => {} })))
    .rejects.toMatchObject({ message: 'Admission state unavailable', cause: expect.any(Error) });
});

// A real child tests the referenced timer and signal lifecycle, not just callbacks.
const childSource = `
  import { createRequire, registerHooks } from 'node:module';
  import { existsSync, readFileSync } from 'node:fs';
  import { pathToFileURL } from 'node:url';
  const { transformSync } = createRequire(import.meta.resolve('vite'))('rolldown/experimental');
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier.endsWith('?raw')) return next(specifier, context);
      if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
        const candidate = new URL(specifier.endsWith('.js') ? specifier.slice(0, -3) + '.ts' : specifier + '.ts', context.parentURL);
        if (existsSync(candidate)) return next(candidate.href, context);
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url.endsWith('?raw')) return { format: 'module', shortCircuit: true, source: 'export default ' + JSON.stringify(readFileSync(new URL(url), 'utf8')) };
      if (url.endsWith('.ts')) return { format: 'module', shortCircuit: true, source: transformSync(url, readFileSync(new URL(url), 'utf8')).code };
      return next(url, context);
    }
  });
  const { startMaintenanceHub } = await import(pathToFileURL(process.argv[2]).href);
  const { runV0Service } = await import(pathToFileURL(process.argv[3]).href);
  let starts = 0;
  process.on('message', () => process.send({ kind: 'observation', starts }));
  process.channel.unref();
  await runV0Service(async () => {
    const service = await startMaintenanceHub(process.argv[1], async () => {
      starts++;
      const serving = setInterval(() => {}, 2 ** 30);
      return { async stop() { clearInterval(serving); } };
    });
    process.send({ kind: 'ready', starts });
    return service;
  });
`;

function launchChild(root: string) {
  const helper = fileURLToPath(new URL("../maintenance-hub.ts", import.meta.url));
  const service = fileURLToPath(new URL("../relocate/service.ts", import.meta.url));
  const child = spawn(process.execPath, ["--input-type=module", "--eval", childSource, root, helper, service], {
    env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, VITEST: "true", SPIDER_TEST_FIXTURE_CHECKOUT: process.cwd(), SPIDER_GLOBAL_ROOT: root },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  child.stderr!.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject); child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const messages: unknown[] = [];
  let waiting: ((value: unknown) => void) | undefined;
  child.on("message", message => { if (waiting) { const resolve = waiting; waiting = undefined; resolve(message); } else messages.push(message); });
  const next = () => Promise.race([
    messages.length ? Promise.resolve(messages.shift()) : new Promise(resolve => { waiting = resolve; }),
    exited.then(value => { throw new Error(`child exited before handshake: ${JSON.stringify(value)} ${stderr}`); }),
  ]);
  onTestFinished(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM"); await exited; });
  return { child, exited, next };
}

it.each(["SIGTERM", "SIGINT"] as const)("keeps a denied hub parked across release until %s", async signal => {
  const root = fixture();
  await beginPause(root, run);
  const parked = launchChild(root);
  expect(await parked.next()).toEqual({ kind: "ready", starts: 0 });
  await endPause(root, run);
  parked.child.send("observe");
  expect(await parked.next()).toEqual({ kind: "observation", starts: 0 });
  expect(parked.child.kill(signal)).toBe(true);
  expect(await parked.exited).toEqual({ code: 0, signal: null });
  const fresh = launchChild(root);
  expect(await fresh.next()).toEqual({ kind: "ready", starts: 1 });
  expect(fresh.child.kill(signal)).toBe(true);
  expect(await fresh.exited).toEqual({ code: 0, signal: null });
});

it.each(["hub", "hub-v0"])("exits without starting %s on a corrupt maintenance marker", async command => {
  const root = fixture();
  writeFileSync(join(root, "roam", "maintenance.json"), "broken", { mode: 0o600 });
  let starts = 0;
  const start = async () => { starts++; return { stop: async () => {} }; };
  vi.spyOn(productionHub, "startProductionHub").mockImplementation(start as typeof productionHub.startProductionHub);
  const pending = main(["roam", command], { out() {}, err() {} }, { v0: { hub: start } });
  const signal = setImmediate(() => process.emit("SIGTERM"));
  const code = await pending;
  clearImmediate(signal);
  expect(code).toBe(1);
  expect(starts).toBe(0);
});

it.each(["hub", "hub-v0"])("exits when the %s maintenance lock is temporarily unavailable", async command => {
  fixture();
  vi.spyOn(registry, "withProcessLock").mockRejectedValue(Object.assign(new Error("lock unavailable"), { code: "lock-owner-uncertain" }));
  let starts = 0;
  const errors: string[] = [];
  const start = async () => { starts++; return { stop: async () => {} }; };
  vi.spyOn(productionHub, "startProductionHub").mockImplementation(start as typeof productionHub.startProductionHub);
  const result = main(["roam", command], { out() {}, err(text) { errors.push(text); } }, { v0: { hub: start } });
  const signal = setImmediate(() => process.emit("SIGTERM"));
  const code = await result;
  clearImmediate(signal);
  expect(code).toBe(1);
  expect(starts).toBe(0);
  expect(errors.join("")).toContain("lock-owner-uncertain");
});

it("masks a short bearer value in a start error and keeps the rest", () => {
  const value = ["ab", "12"].join("");
  const output = serviceFailure(new Error(`Request refused: Bearer ${value} for the store`));
  expect(output).not.toContain(value);
  expect(output).toContain("Request refused");
  expect(output).toContain("for the store");
});

it("masks credentials that span lines and still logs one line", () => {
  const first = ["qv", "7k", "x2"].join(""), second = ["zr", "4m", "w9"].join("");
  const output = serviceFailure(new Error(
    `Start refused\nmachine store.invalid\nlogin reader\npassword ${first}\n`,
    { cause: new Error(`Bad settings\npassword: |\n  ${second}\nregion: west\n`) }));
  expect(output).not.toContain(first);
  expect(output).not.toContain(second);
  expect(output).not.toContain("\n");
  expect(output).toContain("Start refused");
  expect(output).toContain("Bad settings");
});

it("masks dotted credential values and keeps ordinary start errors", () => {
  // Dotted words look like a code reference to the first scrubber.
  const value = ["qx7a", "br3e", "kn0o"].join(".");
  const output = serviceFailure(new Error(`Start failed password=${value} at boot`, { cause: new Error(`token: ${value}`) }));
  expect(output).not.toContain(value);
  expect(output).toContain("Start failed");
  const plain = "Cannot open /fixture/spider.db: SQLITE_BUSY database is locked";
  expect(serviceFailure(new Error(plain))).toBe(`Error: ${plain}`);
});
