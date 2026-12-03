import { afterAll, afterEach, expect, it, vi } from "vitest";
import { access, chmod, link, readFile, symlink, utimes, writeFile } from "node:fs/promises";
import { unlinkSync } from "node:fs";
import * as fs from "node:fs";
import * as http from "node:http";
import { join } from "node:path";
import * as runtime from "../server-runtime.js";
import * as lock from "../server-lock.js";
vi.mock("node:fs", async original => ({ ...await original<typeof import("node:fs")>() }));
vi.mock("node:http", async original => ({ ...await original<typeof import("node:http")>() }));
vi.mock("../server-lock.js", async original => ({ ...await original<typeof import("../server-lock.js")>() }));
let fixtures: any;
async function setup() {
  const h = await import(/* @vite-ignore */ new URL("./fixtures/dashboard-process.mjs", import.meta.url).href);
  fixtures ??= await h.processFixtures();
  return { h, f: await fixtures.fixture() };
}
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); await fixtures?.cleanup(); });
afterAll(async () => { await fixtures?.dispose(); });
function isolate(f: any) {
  for (const key of ["HOME", "SPIDER_GLOBAL_ROOT", "PI_CODING_AGENT_DIR", "SPIDER_FIXTURE_OBSERVED"]) vi.stubEnv(key, f.env[key]);
}
async function launched(f: any, overrides?: any) {
  const result = await f.start("launch", overrides).exited;
  expect(result.code, result.stderr).toBe(0);
  const row = JSON.parse(result.stdout); f.pids.add(row.pid); return row;
}
async function launchCohort(f: any, h: any, expected: string, start: (launch: (options?: any) => void) => Promise<void>) {
  const guard = `${f.options.lockFile}.guard`, id = "b".repeat(32);
  const processIdentity = await runtime.usageProcessIdentity(process.pid);
  expect(processIdentity).toBeTypeOf("string");
  await lock.writeServerRecord(guard, { version: 1, instanceId: id, pid: process.pid, processIdentity, createdAt: Date.now() }, true);
  const pending: Promise<any>[] = [];
  const launch = (options?: any) => {
    const result = launched(f, options);
    // A launcher can fail while the stagger or intent wait is still in progress.
    void result.catch(() => {});
    pending.push(result);
  };
  let failure: { error: unknown } | undefined;
  try {
    await start(launch);
    // Spawning a process does not guarantee that it has advertised yet.
    await h.waitFor(async () => JSON.parse(await readFile(join(f.privateDir, "replace-intent.json"), "utf8").catch(() => "null"))?.serverBuild === expected);
  } catch (error) { failure = { error }; }
  finally { await lock.removeServerRecord(guard, id); }
  const settled = await Promise.allSettled(pending);
  if (failure) throw failure.error;
  return settled.map(result => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}
async function marker(f: any, build: string) {
  const file = join(f.privateDir, "replace-intent.json");
  await lock.writeServerRecord(file, { version: 1, instanceId: "a".repeat(32), serverBuild: build,
    pid: process.pid, processIdentity: await runtime.usageProcessIdentity(process.pid), expiresAt: Date.now() + 10000 });
  return file;
}
const NEWEST = "synthetic@2026-10-07T00:00:00Z";
for (const kind of ["cold mixed builds", "two newer builds", "staggered newer builds"]) {
  it(`${kind}: three bounded rounds return zero dead URLs and finish on the newest build`, async () => {
    for (let round = 0; round < 3; round++) {
      const { h, f } = await setup();
      const newUrl = await fixtures.buildBundle(h.NEW_BUILD), newestUrl = await fixtures.buildBundle(NEWEST);
      if (kind !== "cold mixed builds") await launched(f);
      const n1 = { bundleUrl: newUrl, serverBuild: h.NEW_BUILD }, n2 = { bundleUrl: newestUrl, serverBuild: NEWEST };
      const expected = kind === "cold mixed builds" ? h.NEW_BUILD : NEWEST;
      const rows = await launchCohort(f, h, expected, async launch => {
        if (kind === "staggered newer builds") {
          launch(n1);
          // The guard holds both launchers, so the stagger only changes which intent is written first.
          await new Promise(resolve => setTimeout(resolve, round * 30));
          launch(n2);
        } else {
          const order = kind === "cold mixed builds" ? [undefined, n1, undefined, n1, undefined, undefined] : [n1, undefined, n2, undefined, n1, n2, undefined, undefined];
          for (const options of order) launch(options);
        }
      });
      const owner = JSON.parse(await readFile(f.options.lockFile, "utf8"));
      expect(owner.serverBuild).toBe(expected);
      expect(new Set(rows.map(r => r.pid)).size, `round ${round}`).toBe(1);
      expect(owner.pid, `round ${round}`).toBe(rows[0].pid);
      for (const row of rows) {
        const u = new URL(row.bootstrapUrl);
        expect((await h.reply(row.port, u.pathname + u.search)).status, `round ${round}`).toBe(303);
      }
      await fixtures.cleanup();
    }
  }, 90000);
}
it("cold start advertises intent before entering an occupied launch guard", async () => {
  const { h, f } = await setup();
  const guard = `${f.options.lockFile}.guard`;
  await lock.writeServerRecord(guard, { instanceId: "b".repeat(32), pid: process.pid, processIdentity: await runtime.usageProcessIdentity(process.pid), createdAt: Date.now() }, true);
  const launch = launched(f);
  let intent;
  try { intent = await h.waitFor(async () => JSON.parse(await readFile(join(f.privateDir, "replace-intent.json"), "utf8").catch(() => "null")), 1500).catch(() => undefined); }
  finally { unlinkSync(guard); }
  await launch;
  expect(intent?.serverBuild).toBe(h.OLD_BUILD);
});
it("a stalled newer marker over the full launch deadline mints zero bootstrap nonces", async () => {
  const { h, f } = await setup(); await launched(f); isolate(f);
  // Finish the real executable probe before the clock starts advancing to pending timers.
  await expect(runtime.usableUsageNode(Infinity)).resolves.toBe(true);
  await marker(f, h.NEW_BUILD);
  const request = vi.spyOn(http, "request");
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setTimerTickMode("nextTimerAsync");
  const error = await runtime.ensureUsageServer(f.options).catch(error => error);
  expect(request.mock.calls.filter(([options]) => typeof options === "object" && "path" in options && options.path === "/local/bootstrap-nonce")).toHaveLength(0);
  expect(error.message).toBe("usage-server-busy");
});
it("deadline reached while yielding the guard preserves the busy failure code", async () => {
  const { h, f } = await setup(); await launched(f); isolate(f); await marker(f, h.NEW_BUILD);
  const remove = lock.removeServerRecord, expires = Date.now() + 2000;
  vi.spyOn(lock, "removeServerRecord").mockImplementation(async (file, instanceId) => {
    const removed = await remove(file, instanceId);
    if (file === `${f.options.lockFile}.guard`) vi.spyOn(Date, "now").mockReturnValue(expires);
    return removed;
  });
  await expect(runtime.ensureUsageServer(f.options, { deadlineMs: 1200 })).rejects.toThrow("usage-server-busy");
});

it("an equal-build marker does not stall reuse", async () => {
  const { h, f } = await setup(); const first = await launched(f); await marker(f, h.OLD_BUILD);
  const next = await launched(f);
  expect(next.pid).toBe(first.pid); expect(next.reused).toBe(true);
});
it("EPERM for a recorded lock owner permits a fresh server", async () => {
  const { f } = await setup(); isolate(f);
  await lock.writeServerRecord(f.options.lockFile, { version: 1, instanceId: "a".repeat(32), pid: 99999998, port: 12345, secret: "a".repeat(43), processIdentity: "old-birth" });
  const original = process.kill.bind(process);
  vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid === 99999998 && signal === 0) throw Object.assign(new Error("foreign owner"), { code: "EPERM" });
    return original(pid, signal);
  });
  const pending = runtime.ensureUsageServer(f.options);
  await expect(pending).resolves.toMatchObject({ reused: false });
  const row = await pending; f.pids.add(row.pid);
  expect(row.pid).not.toBe(99999998);
});
it.each(["wrong-mode", "hard-linked", "symlink"])("a %s marker is swept under the guard and newer launches succeed", async kind => {
  const { h, f } = await setup(); await launched(f);
  const file = await marker(f, h.NEW_BUILD), outside = join(f.root, "untouched-marker");
  if (kind === "wrong-mode") await chmod(file, 0o644);
  if (kind === "hard-linked") await link(file, outside);
  if (kind === "symlink") { await writeFile(outside, "untouched"); unlinkSync(file); await symlink(outside, file); }
  const bundleUrl = await fixtures.buildBundle(h.NEW_BUILD);
  const row = await launched(f, { bundleUrl, serverBuild: h.NEW_BUILD }); expect(row.serverBuild).toBe(h.NEW_BUILD);
  await expect(access(file)).rejects.toThrow();
  if (kind === "symlink") expect(await readFile(outside, "utf8")).toBe("untouched");
});
it.each(["processIdentity", "serverBuild"])("intent compare-and-delete preserves a successor with a changed %s", async key => {
  const { h, f } = await setup(); const file = await marker(f, h.NEW_BUILD);
  const owned = await lock.readServerRecord(file);
  const successor = { ...owned, [key]: "successor" };
  await lock.writeServerRecord(file, successor);
  expect(await lock.removeServerIntent(file, owned)).toBe(false);
  expect(await lock.readServerRecord(file)).toEqual(successor);
});
it("intent cleanup rechecks the moved inode and restores a raced successor", async () => {
  const { h, f } = await setup(); const file = await marker(f, h.NEW_BUILD);
  const owned = await lock.readServerRecord(file), successor = { ...owned, instanceId: "b".repeat(32) };
  const rename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (from === file && String(to).includes(".reclaim-")) {
      fs.unlinkSync(file); fs.writeFileSync(file, JSON.stringify(successor), { mode: 0o600 });
    }
    rename(from, to);
  });
  expect(await lock.removeServerIntent(file, owned)).toBe(false);
  expect(await lock.readServerRecord(file)).toEqual(successor);
});
it("expired marker temp files are swept but fresh marker temps remain", async () => {
  const { f } = await setup(); await launched(f);
  const old = join(f.privateDir, `replace-intent.json.${"a".repeat(32)}`), fresh = join(f.privateDir, `replace-intent.json.${"b".repeat(32)}`);
  for (const file of [old, fresh]) await writeFile(file, JSON.stringify({ instanceId: "a".repeat(32), pid: process.pid, processIdentity: await runtime.usageProcessIdentity(process.pid), serverBuild: f.options.serverBuild }), { mode: 0o600 });
  await utimes(old, new Date(0), new Date(0));
  await launched(f);
  await expect(access(old)).rejects.toThrow(); await access(fresh);
});
