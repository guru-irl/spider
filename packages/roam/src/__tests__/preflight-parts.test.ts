import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { afterEach, expect, it } from "vitest";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import type { Peer, Transport } from "../contracts";
import type { ProbeFileRoute } from "../preflight-transfer";
import { withParts } from "../preflight-parts";

const run = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const machines = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
const release = "a".repeat(64);
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const partDigest = (content: unknown) => hash(Buffer.from(`${canonicalScopedJson(content)}\n`));
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "parts-"))); roots.push(scratch);
  const peers = machines.map((machineId, i) => ({ machineId, alias: `peer${i}`, node: "/node", pi: "/pi", cli: "/cli", core: "/core", globalRoot: `/peer${i}` })) as Peer[];
  const sources = machines.map((machine, i) => ({ version: 1, machine, globalRoot: `/peer${i}`, projects: [], repos: [], transcriptRoots: [], additional: [] }));
  const content = sources.map(source => ({ version: 1, cohort: "demo", machine: source.machine, sources: source, files: [], catalog: null, journal: null,
    machineDirectory: { path: "/machine", kind: "missing" }, configuration: [], headers: [], childBindings: [], errors: [] }));
  const bytes = content.map((part, i) => Buffer.from(JSON.stringify({ kind: "rehearsal", machine: machines[i], cohort: "demo", content: part, run, releaseSha256: release, digest: partDigest(part) })));
  const entries = bytes.map((b, i) => ({ machine: machines[i], bytes: b.length, sha256: hash(b), digest: partDigest(content[i]) }));
  const manifest = { run, releaseSha256: release, cohort: "demo", entries };
  const save = () => writeFileSync(join(scratch, "parts.json"), JSON.stringify(manifest), { mode: 0o600 }); save();
  const request = { run, releaseSha256: release, cohort: "demo", machines, sources, metadataSha256: "b".repeat(64), scratch, writers: [], stores: [], holders: [] };
  const files = new Map<string, Buffer>(peers.map((peer, i) => [posix.join(peer.globalRoot, "roam", "preflight", run, "part.json"), bytes[i]]));
  const routeFor = async (peer: Peer): Promise<ProbeFileRoute> => ({
    resolve: async () => peer.machineId,
    put: async (path: string, value: Buffer) => { files.set(path, value); },
    read: async (path: string, max: number) => { const b = files.get(path); if (!b) throw new Error("not-found"); if (b.length > max) throw new Error("too-large"); return b; },
    remove: async (path: string) => files.delete(path),
  });
  const ports = { peers: async () => peers, route: routeFor, confirmAbsent: async (route: Awaited<ReturnType<typeof routeFor>>, path: string) => {
    try { await route.read(path, 1); return { ok: false as const, reason: "present" }; } catch { return files.has(path) ? { ok: false as const, reason: "present" } : { ok: true as const }; }
  } };
  return { scratch, request, manifest, save, files, ports, content, peers };
}
const transport = {} as Transport;

it("releases only the complete bound set after every peer proves cleanup", async () => {
  const f = fixture();
  const result = await withParts(f.request as never, transport, async parts => parts.map(p => p.content.machine), f.ports);
  expect(result).toEqual(machines);
  expect(f.files.size).toBe(0);
  expect(existsSync(join(f.scratch, "parts-work"))).toBe(false);
});

it.each(["extra", "missing", "duplicate", "swapped", "replayed", "truncated"])("holds %s parts without inspection", async kind => {
  const f = fixture();
  const extraMachineId = "33333333-3333-4333-8333-333333333333";
  if (kind === "extra") f.manifest.entries.push({ ...f.manifest.entries[0], machine: extraMachineId });
  if (kind === "missing") f.manifest.entries.pop();
  if (kind === "duplicate") f.manifest.entries[1] = { ...f.manifest.entries[0] };
  if (kind === "replayed") f.manifest.releaseSha256 = "c".repeat(64);
  if (kind === "swapped") { const paths = [...f.files.keys()]; const a = f.files.get(paths[0])!; f.files.set(paths[0], f.files.get(paths[1])!); f.files.set(paths[1], a); }
  if (kind === "truncated") { const path = [...f.files.keys()][0]; f.files.set(path, f.files.get(path)!.subarray(1)); }
  f.save(); let inspected = false;
  const reason = kind === "swapped" ? "part-digest" : kind === "truncated" ? "part-size" : "part-set";
  await expect(withParts(f.request as never, transport, async () => { inspected = true; }, f.ports)).rejects.toThrow(reason);
  expect(inspected).toBe(false);
});

it("does not return a callback result when remote cleanup is unproved", async () => {
  const f = fixture();
  f.ports.confirmAbsent = async () => ({ ok: false as const, reason: "denied" });
  await expect(withParts(f.request as never, transport, async () => "done", f.ports)).rejects.toThrow("cleanup-unproved");
  expect(existsSync(join(f.scratch, "parts-work"))).toBe(true);
});

it("cleans local and remote files when the callback fails", async () => {
  const f = fixture();
  await expect(withParts(f.request as never, transport, async (_parts, directory) => {
    writeFileSync(join(directory, "bundle.json"), "private", { mode: 0o600 }); throw new Error("private message");
  }, f.ports)).rejects.toThrow("unavailable");
  expect(f.files.size).toBe(0);
  expect(existsSync(join(f.scratch, "parts-work"))).toBe(false);
});

it("refuses an abandoned directory without inspecting or deleting it", async () => {
  const f = fixture(); mkdirSync(join(f.scratch, "parts-work"), { mode: 0o700 }); let inspected = false;
  await expect(withParts(f.request as never, transport, async () => { inspected = true; }, f.ports)).rejects.toThrow("abandoned-scratch");
  expect(inspected).toBe(false);
  expect(existsSync(join(f.scratch, "parts-work"))).toBe(true);
});

it.each(["swapped", "replayed", "content-digest"])("holds %s even when the operator byte hash matches", async kind => {
  const f = fixture(); const paths = [...f.files.keys()];
  const envelope = JSON.parse(f.files.get(kind === "swapped" ? paths[1] : paths[0])!.toString());
  if (kind === "replayed") envelope.run = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  if (kind === "content-digest") envelope.content.machineDirectory.path = "/changed";
  const bytes = Buffer.from(JSON.stringify(envelope)); f.files.set(paths[0], bytes);
  f.manifest.entries[0].bytes = bytes.length; f.manifest.entries[0].sha256 = hash(bytes); f.save();
  let inspected = false;
  await expect(withParts(f.request as never, transport, async () => { inspected = true; }, f.ports))
    .rejects.toThrow(kind === "content-digest" ? "part-digest" : "part-binding");
  expect(inspected).toBe(false);
});

it("uses a fresh absence observation after an uncertain removal", async () => {
  const f = fixture(); const makeRoute = f.ports.route;
  f.ports.route = async peer => { const route = await makeRoute(peer); return { ...route, remove: async path => { await route.remove(path); return false; } }; };
  expect(await withParts(f.request as never, transport, async () => "done", f.ports)).toBe("done");
  expect(f.files.size).toBe(0);
});

it("holds without a cleanup provider", async () => {
  const f = fixture(); let inspected = false;
  await expect(withParts(f.request as never, transport, async () => { inspected = true; })).rejects.toThrow("cleanup-unproved");
  expect(inspected).toBe(false);
});

it("pins the request across asynchronous route discovery", async () => {
  const f = fixture();
  f.ports.peers = async () => { f.request.run = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"; return f.peers; };
  expect(await withParts(f.request as never, transport, async parts => parts.map(p => p.content.machine), f.ports)).toEqual(machines);
});

it("rejects extra manifest fields rather than accepting a remote path", async () => {
  const f = fixture(); Object.assign(f.manifest.entries[0], { path: "/untrusted" }); f.save(); let inspected = false;
  await expect(withParts(f.request as never, transport, async () => { inspected = true; }, f.ports)).rejects.toThrow("part-set");
  expect(inspected).toBe(false);
});

it("refuses an unsafe enrolled root without reading or inspecting", async () => {
  const f = fixture(); f.peers[0].globalRoot = "/"; let inspected = false;
  await expect(withParts(f.request as never, transport, async () => { inspected = true; }, f.ports)).rejects.toThrow("part-set");
  expect(inspected).toBe(false);
});

it("preserves a cohort refusal through cleanup", async () => {
  const f = fixture();
  expect(await withParts(f.request as never, transport, async () => ({ ok: false, reason: "cohort-incomplete" }), f.ports))
    .toEqual({ ok: false, reason: "cohort-incomplete" });
  expect(f.files.size).toBe(0);
});
