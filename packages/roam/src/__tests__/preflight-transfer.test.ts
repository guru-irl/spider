import { expect, it, onTestFinished, vi } from "vitest";
import crypto, { createHash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { probeTransfer, type ProbeFileRoute, type ProbeSlot } from "../preflight-transfer";
import { DEFAULT_LIMITS, type Peer } from "../contracts";

const machine = "00000000-0000-4000-8000-000000000001";
const run = "00000000-0000-4000-8000-000000000002";
const peer: Peer = { machineId: machine, alias: "peer.invalid", node: "/bin/node", pi: "/bin/pi",
  cli: "/app/cli", core: "/app/core", globalRoot: "/app/root" };
const scratchRoot = "/fixture/scratch";
const slot: ProbeSlot = { machine, run, directory: "/fixture/scratch/reserved" };
const verifiedRoute = { async resolve() { return machine; } };

it("returns provisional evidence for an exact binary round trip", async () => {
  const files = new Map<string, Buffer>();
  const writes: { path: string; bytes: Buffer }[] = [];
  const route: ProbeFileRoute = {
    ...verifiedRoute,
    async put(path, bytes) { writes.push({ path, bytes: Buffer.from(bytes) }); files.set(path, Buffer.from(bytes)); },
    async read(path) { const bytes = files.get(path); if (!bytes) throw new Error("missing"); return Buffer.from(bytes); },
    async remove(path) { return files.delete(path); },
  };
  const result = await probeTransfer(route, peer, slot, scratchRoot);
  expect(writes).toHaveLength(1);
  expect(writes[0].path).toBe("/fixture/scratch/reserved/nonce");
  expect(writes[0].bytes).toHaveLength(32);
  expect(result).toEqual({ ok: true, provisional: true, cleanup: {
    run, machine, path: "/fixture/scratch/reserved/nonce",
    token: createHash("sha256").update(writes[0].bytes).digest("hex"), removed: true,
  } });
  expect(files.size).toBe(0);
});

it("rejects a file route that changes one byte", async () => {
  let stored = Buffer.alloc(0);
  const route: ProbeFileRoute = {
    ...verifiedRoute,
    async put(_path, bytes) { stored = Buffer.from(bytes); },
    async read() { const changed = Buffer.from(stored); changed[0] ^= 0xff; return changed; },
    async remove() { return true; },
  };
  const result = await probeTransfer(route, peer, slot, scratchRoot);
  expect(result.ok).toBe(false);
});

it("rejects a reply longer than the nonce", async () => {
  let stored = Buffer.alloc(0);
  const route: ProbeFileRoute = {
    ...verifiedRoute,
    async put(_path, bytes) { stored = Buffer.from(bytes); },
    async read() { return Buffer.concat([stored, Buffer.from([0])]); },
    async remove() { return true; },
  };
  expect(await probeTransfer(route, peer, slot, scratchRoot)).toMatchObject({ ok: false, reason: "transfer-mismatch" });
});

it("retains the validated slot binding if the caller changes its object", async () => {
  let stored = Buffer.alloc(0);
  const mutable = { ...slot };
  const route: ProbeFileRoute = {
    ...verifiedRoute,
    async put(_path, bytes) { stored = Buffer.from(bytes); mutable.run = machine; mutable.directory = "/outside"; },
    async read() { return stored; },
    async remove() { return true; },
  };
  const result = await probeTransfer(route, peer, mutable, scratchRoot);
  expect(result).toMatchObject({ ok: true, cleanup: { run, machine, path: "/fixture/scratch/reserved/nonce" } });
});

it("rejects a truncated nonce and still attempts cleanup", async () => {
  let stored = Buffer.alloc(0), removals = 0;
  const route: ProbeFileRoute = {
    ...verifiedRoute,
    async put(_path, bytes) { stored = Buffer.from(bytes); },
    async read() { return stored.subarray(0, stored.length - 1); },
    async remove() { removals++; return true; },
  };
  expect(await probeTransfer(route, peer, slot, scratchRoot)).toMatchObject({
    ok: false, reason: "transfer-mismatch", cleanup: { removed: true },
  });
  expect(removals).toBe(1);
});

it("holds on a stale read handle without exposing its error", async () => {
  let writes = 0, removals = 0;
  const route: ProbeFileRoute = {
    ...verifiedRoute,
    async put() { writes++; },
    async read() { throw new Error("/private/detail\nforged"); },
    async remove() { removals++; return true; },
  };
  const result = await probeTransfer(route, peer, slot, scratchRoot);
  expect(result).toMatchObject({ ok: false, reason: "transfer-read", cleanup: { removed: true } });
  expect(JSON.stringify(result)).not.toContain("private");
  expect([writes, removals]).toEqual([1, 1]);
});

it.each(["refused", "failed"] as const)("keeps cleanup pending when removal is %s", async failure => {
  let stored = Buffer.alloc(0), removals = 0;
  const route: ProbeFileRoute = {
    ...verifiedRoute,
    async put(_path, bytes) { stored = Buffer.from(bytes); },
    async read() { return Buffer.from(stored); },
    async remove() { removals++; if (failure === "failed") throw new Error("/private/detail"); return false; },
  };
  const result = await probeTransfer(route, peer, slot, scratchRoot);
  expect(result).toMatchObject({ ok: true, provisional: true, cleanup: { removed: false } });
  expect(removals).toBe(1);
});

it("does not write when the reserved slot belongs to another machine", async () => {
  let writes = 0;
  const route: ProbeFileRoute = {
    ...verifiedRoute,
    async put() { writes++; },
    async read() { return Buffer.alloc(0); },
    async remove() { return true; },
  };
  const result = await probeTransfer(route, peer, { ...slot, machine: run }, scratchRoot);
  expect(result).toEqual({ ok: false, reason: "transfer-slot" });
  expect(writes).toBe(0);
});

it("does not retry a write after delivery when its reply is lost", async () => {
  let writes = 0, reads = 0, removals = 0;
  let delivered = Buffer.alloc(0);
  const route: ProbeFileRoute = {
    ...verifiedRoute,
    async put(_path, bytes) { writes++; delivered = Buffer.from(bytes); throw new Error("/private/detail"); },
    async read() { reads++; return delivered; },
    async remove() { removals++; return true; },
  };
  const result = await probeTransfer(route, peer, slot, scratchRoot);
  expect(result).toEqual({ ok: false, reason: "transfer-write", cleanup: {
    run, machine, path: "/fixture/scratch/reserved/nonce",
    token: createHash("sha256").update(delivered).digest("hex"), removed: false,
  } });
  expect([writes, reads, removals]).toEqual([1, 0, 1]);
});

it("times out an unresolved write and leaves cleanup pending", async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let writes = 0, removals = 0;
  const route: ProbeFileRoute = {
    ...verifiedRoute,
    async put() { writes++; await gate; },
    async read() { return Buffer.alloc(0); },
    async remove() { removals++; return true; },
  };
  const pending = probeTransfer(route, peer, slot, scratchRoot);
  onTestFinished(async () => { release(); await pending; vi.useRealTimers(); });
  let result: Awaited<typeof pending> | undefined;
  void pending.then(value => { result = value; });
  await vi.advanceTimersByTimeAsync(DEFAULT_LIMITS.fileMs);
  expect(result).toMatchObject({ ok: false, reason: "transfer-write", cleanup: { removed: false } });
  expect([writes, removals]).toEqual([1, 1]);
});

it("returns pending cleanup if the removal reply never arrives", async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const gate = new Promise<boolean>(resolve => { release = () => resolve(true); });
  let stored = Buffer.alloc(0), removals = 0;
  const route: ProbeFileRoute = {
    ...verifiedRoute,
    async put(_path, bytes) { stored = Buffer.from(bytes); },
    async read() { return Buffer.from(stored); },
    async remove() { removals++; return gate; },
  };
  const pending = probeTransfer(route, peer, slot, scratchRoot);
  onTestFinished(async () => { release(); await pending; vi.useRealTimers(); });
  let result: Awaited<typeof pending> | undefined;
  void pending.then(value => { result = value; });
  await vi.advanceTimersByTimeAsync(DEFAULT_LIMITS.fileMs);
  expect(result).toMatchObject({ ok: true, provisional: true, cleanup: { removed: false } });
  expect(removals).toBe(1);
});

it("holds without writing if secure nonce generation fails", async () => {
  const spy = vi.spyOn(crypto, "randomBytes").mockImplementation(() => { throw new Error("/private/detail"); });
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  let writes = 0;
  const route: ProbeFileRoute = {
    ...verifiedRoute,
    async put() { writes++; },
    async read() { return Buffer.alloc(0); },
    async remove() { return true; },
  };
  const result = await probeTransfer(route, peer, slot, scratchRoot).catch(() => ({ thrown: true }));
  expect(result).toEqual({ ok: false, reason: "transfer-nonce" });
  expect(writes).toBe(0);
});

it("rejects malformed matching machine and run identifiers", async () => {
  let writes = 0;
  const route: ProbeFileRoute = {
    ...verifiedRoute,
    async put() { writes++; },
    async read() { return Buffer.alloc(0); },
    async remove() { return true; },
  };
  expect(await probeTransfer(route, { ...peer, machineId: "wrong.invalid" }, { ...slot, machine: "wrong.invalid" }, scratchRoot))
    .toEqual({ ok: false, reason: "transfer-slot" });
  expect(await probeTransfer(route, peer, { ...slot, run: "not-a-uuid" }, scratchRoot))
    .toEqual({ ok: false, reason: "transfer-slot" });
  expect(await probeTransfer(route, peer, slot, "/"))
    .toEqual({ ok: false, reason: "transfer-slot" });
  expect(await probeTransfer(route, peer, slot, "/fixture/scratch/"))
    .toEqual({ ok: false, reason: "transfer-slot" });
  expect(writes).toBe(0);
});

it.each([
  "/fixture/scratch",
  "/fixture/scratch-other/reserved",
  "/fixture/scratch/../outside",
  "/fixture/scratch/reserved/../other",
  "fixture/scratch/reserved",
  "/fixture/scratch/reserved\nextra",
])("does not write to an unsafe reservation: %s", async directory => {
  let writes = 0;
  const route: ProbeFileRoute = {
    ...verifiedRoute,
    async put() { writes++; },
    async read() { return Buffer.alloc(0); },
    async remove() { return true; },
  };
  expect(await probeTransfer(route, peer, { ...slot, directory }, scratchRoot))
    .toEqual({ ok: false, reason: "transfer-slot" });
  expect(writes).toBe(0);
});


it("refuses a route resolved to another machine without writing", async () => {
  let stored = Buffer.alloc(0), writes = 0, removals = 0;
  const route = {
    async resolve() { return run; },
    async put(_path: string, bytes: Buffer) { writes++; stored = Buffer.from(bytes); },
    async read() { return stored; },
    async remove() { removals++; return true; },
  };
  expect(await probeTransfer(route, peer, slot, scratchRoot))
    .toEqual({ ok: false, reason: "transfer-route" });
  expect([writes, removals]).toEqual([0, 0]);
});

it.each(["unknown", "failed"] as const)("refuses an %s route identity before writing", async state => {
  let writes = 0, removals = 0;
  const route = {
    async resolve() { if (state === "failed") throw new Error("/private/detail"); return null; },
    async put() { writes++; },
    async read() { return Buffer.alloc(0); },
    async remove() { removals++; return true; },
  };
  expect(await probeTransfer(route, peer, slot, scratchRoot))
    .toEqual({ ok: false, reason: "transfer-route" });
  expect([writes, removals]).toEqual([0, 0]);
});

it.each(["changed", "unknown", "failed"] as const)("holds cleanup if the route identity is %s after reading", async state => {
  let stored = Buffer.alloc(0), identity: string | null = machine, removals = 0;
  let fail = false;
  const route = {
    async resolve() { if (fail) throw new Error("/private/detail"); return identity; },
    async put(_path: string, bytes: Buffer) { stored = Buffer.from(bytes); },
    async read() { identity = state === "changed" ? run : null; fail = state === "failed"; return stored; },
    async remove() { removals++; return true; },
  };
  expect(await probeTransfer(route, peer, slot, scratchRoot)).toMatchObject({
    ok: false, reason: "transfer-route", cleanup: { run, machine, removed: false },
  });
  expect(removals).toBe(0);
});

it("refuses an oversized read and requests the transport byte cap", async () => {
  let stored = Buffer.alloc(0), requested: number | undefined;
  const route = {
    ...verifiedRoute,
    async put(_path: string, bytes: Buffer) { stored = Buffer.from(bytes); },
    async read(_path: string, maxBytes: number) { requested = maxBytes; return Buffer.concat([stored, Buffer.alloc(2)]); },
    async remove() { return true; },
  };
  expect(await probeTransfer(route, peer, slot, scratchRoot)).toMatchObject({
    ok: false, reason: "transfer-size", cleanup: { removed: true },
  });
  expect(requested).toBe(33);
});

it.each(["write", "read"] as const)("does not remove through a changed route after %s fails", async operation => {
  let identity = machine, removals = 0;
  const route = {
    async resolve() { return identity; },
    async put() { if (operation === "write") { identity = run; throw new Error("lost reply"); } },
    async read(): Promise<Buffer> { identity = run; throw new Error("stale handle"); },
    async remove() { removals++; return true; },
  };
  expect(await probeTransfer(route, peer, slot, scratchRoot)).toMatchObject({
    ok: false, reason: "transfer-route", cleanup: { removed: false },
  });
  expect(removals).toBe(0);
});

it.each(["changed", "unknown", "failed"] as const)("refuses a route that is %s before cleanup", async state => {
  let stored = Buffer.alloc(0), resolutions = 0, removals = 0;
  const route = {
    async resolve() {
      if (++resolutions <= 2) return machine;
      if (state === "failed") throw new Error("/private/detail");
      return state === "changed" ? run : null;
    },
    async put(_path: string, bytes: Buffer) { stored = Buffer.from(bytes); },
    async read() { return stored; },
    async remove() { removals++; return true; },
  };
  expect(await probeTransfer(route, peer, slot, scratchRoot)).toMatchObject({
    ok: false, reason: "transfer-route", cleanup: { removed: false },
  });
  expect(removals).toBe(0);
});

it("times out an unknown route identity without writing", async () => {
  vi.useFakeTimers();
  let release!: () => void, writes = 0;
  const gate = new Promise<string>(resolve => { release = () => resolve(machine); });
  const route = {
    async resolve() { return gate; },
    async put() { writes++; },
    async read() { return Buffer.alloc(0); },
    async remove() { return true; },
  };
  const pending = probeTransfer(route, peer, slot, scratchRoot);
  onTestFinished(async () => { release(); await pending; vi.useRealTimers(); });
  let result: Awaited<typeof pending> | undefined;
  void pending.then(value => { result = value; });
  await vi.advanceTimersByTimeAsync(DEFAULT_LIMITS.fileMs);
  expect(result).toEqual({ ok: false, reason: "transfer-route" });
  expect(writes).toBe(0);
});
