import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { readFileSync, writeFileSync } from "node:fs";
import { createProductionIntercomEnrollmentPorts } from "../intercom-production";
import { join } from "node:path";
import { createIntercomRegistry } from "../intercom-registry";
import { provisionIntercomEnrollment, revokeIntercomPair } from "../intercom-enrollment";
import { scenario, cleanupPairScenarios, pairScenarioOwnsPath } from "./intercom-pair-fixture";

vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async open(...args: Parameters<typeof fs.open>) {
      const handle = await fs.open(...args);
      const [file] = args;
      // These peers share one process and never restart. Keep real writes,
      // locks, and atomic renames, but skip async fsync on fixture paths.
      if (typeof file === "string" && pairScenarioOwnsPath(file)) handle.sync = async () => {};
      return handle;
    },
  };
});

vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const fixtureFiles = new Set<number>();
  return {
    ...fs,
    openSync(...args: Parameters<typeof fs.openSync>) {
      const fd = fs.openSync(...args);
      const [file] = args;
      if (typeof file === "string" && pairScenarioOwnsPath(file)) fixtureFiles.add(fd);
      return fd;
    },
    fsyncSync(fd: number) {
      if (!fixtureFiles.has(fd)) fs.fsyncSync(fd);
    },
    closeSync(fd: number) {
      fixtureFiles.delete(fd);
      fs.closeSync(fd);
    },
  };
});

// The journal reopens its database for each operation. Keep real commits, but
// these scenarios never restart a peer or test recovery after power loss.
beforeEach(({ onTestFinished }) => {
  const pragma = Database.prototype.pragma;
  const spy = vi.spyOn(Database.prototype, "pragma").mockImplementation(function (this: Database.Database, source, options) {
    if (pairScenarioOwnsPath(this.name) && /^synchronous\s*=/.test(source)) source = "synchronous = OFF";
    return pragma.call(this, source, options);
  });
  onTestFinished(() => { spy.mockRestore(); });
});

const B = "00000000-0000-4000-8000-000000000003";
afterEach(cleanupPairScenarios);

it("enrolls pair-owned units and revokes a live connection before removing only its reserved route", async () => {
  const f = await scenario();
  expect(await provisionIntercomEnrollment(f.request, f.enrollment)).toMatchObject({ code: 0, reason: "intercom-enrolled" });
  expect(f.calls).toContain(`${B}:-T 5 -t ed25519,ecdsa,rsa -p 22 127.0.0.1`);
  const secondRequest = { operation: { ...f.request.operation, id: "enroll-2" }, pairs: [{ ...f.request.pairs[0], pairId: "pair-2", source: f.otherSource, edgeEpoch: "edge-2", connector: { ...f.request.pairs[0].connector, tunnelId: "tunnel-2" } }] };
  const second = createProductionIntercomEnrollmentPorts({ root: f.root, journal: f.journal, transport: f.transport, request: secondRequest, actor: "fixture", now: () => 1000,
    present: async () => {}, approve: async () => true, notify: async () => {}, warn: async () => {} });
  expect((await provisionIntercomEnrollment(secondRequest, second)).code).toBe(0);
  const otherHost = structuredClone(f.units.get(`${B}/spider-pair-pair-2-host.service`)), otherConnect = structuredClone(f.units.get(`${f.otherSource.machineId}/spider-pair-pair-2-connect.service`)), otherRoute = structuredClone(f.otherMachines());
  const otherKey = readFileSync(join(f.locals.get(B)!.home, ".ssh", "authorized_keys"), "utf8").split("\n").find(row => row.endsWith(" spider-intercom:pair-2")); f.connect();
  expect(await revokeIntercomPair("pair-1", f.revokePorts)).toMatchObject({ code: 0, value: { cleanupReason: null } });
  expect(f.connected()).toBe(false); expect(f.machines()).toEqual([]);
  expect(f.units.get(`${B}/spider-pair-pair-2-host.service`)).toEqual(otherHost);
  expect(f.units.get(`${f.otherSource.machineId}/spider-pair-pair-2-connect.service`)).toEqual(otherConnect); expect(f.otherMachines()).toEqual(otherRoute);
  expect(readFileSync(join(f.locals.get(B)!.home, ".ssh", "authorized_keys"), "utf8").split("\n")).toContain(otherKey);
  expect(readFileSync(join(f.locals.get(B)!.home, ".ssh", "authorized_keys"), "utf8")).not.toContain("spider-intercom:pair-1");
  const stopB = f.calls.findIndex(call => call.includes("stop spider-pair-pair-1-host.service")), stopA = f.calls.findIndex(call => call.includes("stop spider-pair-pair-1-connect.service")), removed = f.calls.findIndex(call => call.includes("machine rm spider-pair-pair-1"));
  expect(stopB).toBeGreaterThan(-1); expect(stopA).toBeGreaterThan(stopB); expect(removed).toBeGreaterThan(stopA);
  expect(await createIntercomRegistry(f.source.globalRoot).get("pair-1")).toMatchObject({ state: "revoked", cleanupReason: null });
  expect(await createIntercomRegistry(f.target.globalRoot).get("pair-1")).toMatchObject({ state: "revoked", cleanupReason: null });
}, 5000);

it("converges a connector readiness race through the private setup helper in one enrollment", async () => {
  const f = await scenario(), source = f.locals.get(f.source.machineId)!, run = source.run;
  let attempts = 0;
  source.run = async (argv, options) => {
    if (argv[1] === "machine" && argv[2] === "add" && ++attempts <= 2)
      return { code: 1, stdout: "", errorKind: "unreachable" };
    return run(argv, options);
  };
  const result = await provisionIntercomEnrollment(f.request, f.enrollment);
  expect(result, JSON.stringify(result)).toMatchObject({ code: 0, reason: "intercom-enrolled", value: { pairs: ["pair-1"] } });
  expect(attempts).toBe(3);
  expect(f.machines()).toHaveLength(1);
  expect(f.machines()[0]).toMatchObject({ name: "spider-pair-pair-1", id: "core-b", via: true, session: "default" });
  expect(f.journal.read(f.request.operation.id).filter(row => row.action === "intercom-peer-consent")).toHaveLength(1);
  expect(await createIntercomRegistry(f.source.globalRoot).get("pair-1")).toMatchObject({ state: "active" });
}, 5000);

it("rechecks an existing route after a lost add-machine result", async () => {
  const f = await scenario(), source = f.locals.get(f.source.machineId)!, run = source.run;
  let attempts = 0;
  source.run = async (argv, options) => {
    if (argv[1] === "machine" && argv[2] === "add") {
      attempts++;
      await run(argv, options);
      return { code: 1, stdout: "", errorKind: "unreachable" };
    }
    return run(argv, options);
  };
  expect(await provisionIntercomEnrollment(f.request, f.enrollment)).toMatchObject({ code: 0, reason: "intercom-enrolled" });
  expect(attempts).toBe(1);
  expect(f.machines()).toHaveLength(1);
  expect(f.machines()[0]).toMatchObject({ name: "spider-pair-pair-1", id: "core-b" });
}, 5000);

it("enrolls without a separate SSH listener port in either recipe", async () => {
  const f = await scenario();
  expect(await provisionIntercomEnrollment(f.request, f.enrollment)).toMatchObject({ code: 0, reason: "intercom-enrolled" });
  expect(f.calls).toContain(`${f.source.machineId}:check`);
  expect(f.calls).toContain(`${B}:check`);
  expect(f.calls).toContain(`${B}:-T 5 -t ed25519,ecdsa,rsa -p 22 127.0.0.1`);
}, 5000);

it("refuses enrollment when the listener key is not a system host key", async () => {
  const f = await scenario();
  const file = join(f.target.globalRoot, "system-ssh", "ssh_host_ed25519_key.pub");
  const parts = readFileSync(file, "utf8").split(" "), bytes = Buffer.from(parts[1], "base64");
  bytes[bytes.length - 1] ^= 1;
  writeFileSync(file, `${parts[0]} ${bytes.toString("base64")} fixture\n`);
  expect(await provisionIntercomEnrollment(f.request, f.enrollment)).toMatchObject({ code: 3, reason: "intercom-ssh-host-unverified",
    value: { pairs: [], pending: [{ pairId: "pair-1", reason: "intercom-ssh-host-unverified" }] } });
  expect(f.calls.some(call => call.includes("start spider-pair-pair-1-host.service"))).toBe(false);
  expect(f.machines()).toEqual([]);
}, 5000);

it("a host straggler preserves the key and route until a later retry proves closure", async () => {
  const f = await scenario(); expect((await provisionIntercomEnrollment(f.request, f.enrollment)).code).toBe(0); f.connect(); f.straggler(true);
  expect(await revokeIntercomPair("pair-1", f.revokePorts)).toMatchObject({ code: 3, reason: "intercom-revocation-unconfirmed" });
  expect(readFileSync(join(f.locals.get(B)!.home, ".ssh", "authorized_keys"), "utf8")).toContain("spider-intercom:pair-1"); expect(f.machines()).toHaveLength(1);
  f.straggler(false);
  expect(await revokeIntercomPair("pair-1", f.revokePorts)).toMatchObject({ code: 0, value: { cleanupReason: null } }); expect(f.machines()).toEqual([]);
}, 5000);

it.each(["live", "finished"])("only live terminals block route removal when the retained row is %s", async state => {
  const f = await scenario(); expect((await provisionIntercomEnrollment(f.request, f.enrollment)).code).toBe(0); f.terminals([{ address: "spider-pair-pair-1/t1", state }]);
  expect(await revokeIntercomPair("pair-1", f.revokePorts)).toMatchObject({ code: 0, value: { cleanupReason: state === "live" ? "intercom-revocation-shared-jobs" : null } });
  expect(f.calls.some(call => call.includes("machine rm"))).toBe(state === "finished"); expect(f.machines()).toHaveLength(state === "live" ? 1 : 0);
  f.terminals([]); expect(await revokeIntercomPair("pair-1", f.revokePorts)).toMatchObject({ code: 0, value: { cleanupReason: null } });
}, 5000);

it("a terminal listing error leaves route cleanup pending", async () => {
  const f = await scenario(); expect((await provisionIntercomEnrollment(f.request, f.enrollment)).code).toBe(0); f.listingError(true);
  expect(await revokeIntercomPair("pair-1", f.revokePorts)).toMatchObject({ code: 0, value: { cleanupReason: "intercom-revocation-cleanup-pending" } });
  expect(f.calls.some(call => call.includes("machine rm"))).toBe(false); expect(f.machines()).toHaveLength(1);
}, 5000);

it("never removes a reserved route whose recorded configuration changed", async () => {
  const f = await scenario(); expect((await provisionIntercomEnrollment(f.request, f.enrollment)).code).toBe(0); f.mismatch();
  expect(await revokeIntercomPair("pair-1", f.revokePorts)).toMatchObject({ code: 0, value: { cleanupReason: "intercom-revocation-cleanup-pending" } });
  expect(f.calls.some(call => call.includes("machine rm"))).toBe(false); expect(f.machines()).toHaveLength(1);
}, 5000);

it("a changed target core stays unconfirmed without touching the recorded host or key", async () => {
  const f = await scenario(); expect((await provisionIntercomEnrollment(f.request, f.enrollment)).code).toBe(0); f.connect();
  const pin = f.transport.pinIntercomPeer; f.transport.pinIntercomPeer = async peer => { const value = await pin(peer); return peer.machineId === B ? { ...value, coreId: "changed-core" } : value; };
  expect(await revokeIntercomPair("pair-1", f.revokePorts)).toMatchObject({ code: 3, reason: "intercom-revocation-unconfirmed" });
  expect(f.connected()).toBe(true); expect(f.calls.some(call => call.includes("stop spider-pair-pair-1-host.service"))).toBe(false);
  expect(readFileSync(join(f.locals.get(B)!.home, ".ssh", "authorized_keys"), "utf8")).toContain("spider-intercom:pair-1");
}, 5000);

it("unreachable B leaves revocation unconfirmed without removing access", async () => {
  const f = await scenario(); expect((await provisionIntercomEnrollment(f.request, f.enrollment)).code).toBe(0); f.offline(true);
  expect(await revokeIntercomPair("pair-1", f.revokePorts)).toMatchObject({ code: 3, reason: "intercom-revocation-unconfirmed" });
  expect(f.calls.some(call => call.includes(" stop ") || call.includes("machine rm"))).toBe(false); expect(f.machines()).toHaveLength(1);
}, 5000);
