import { expect, it, onTestFinished } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { inspectBundleFile, parseSourceList } from "../ledger-upgrade-inventory";
import { makePart } from "../preflight-part";
import { inspectRehearsal, runRehearsal } from "../preflight-cohort";

const a = "11111111-1111-4111-8111-111111111111";
const b = "22222222-2222-4222-8222-222222222222";
function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "cohort-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const scratch = join(root, "roam", "preflight", a); mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const peerRoot = join(root, "peer");
  const request = { run: a, releaseSha256: "a".repeat(64), cohort: "alpha", machines: [a, b],
    sources: [a, b].map(machine => ({ version: 1 as const, machine, globalRoot: machine === a ? root : peerRoot, projects: [], repos: [], transcriptRoots: [], additional: [] })),
    metadataSha256: "b".repeat(64), scratch, writers: [], stores: [], holders: [] };
  const parts = [a, b].map(machine => ({ version: 1, machine, cohort: "alpha" }));
  const ports = { site: { globalRoot: root, machineId: a, peers: [{ machineId: b, globalRoot: peerRoot }] },
    transportFactory: () => ({}),
    withParts: async (_r: unknown, _t: unknown, cb: (parts: { content: { version: number; machine: string; cohort: string }; sha256: string }[], directory: string) => Promise<unknown>) => cb(parts.map(content => ({ content, sha256: createHash("sha256").update(`${canonicalScopedJson(content)}\n`).digest("hex") })), scratch),
    inspectBundleFile: (_file: string): { verdicts: unknown[]; impacts: unknown[] } => ({ verdicts: [], impacts: [] }), migrationHeld: () => false };
  return { root, scratch, request, parts, ports };
}
function io() { const out: string[] = [], err: string[] = []; return { out, err, sink: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } }; }

it("holds when inspection finds an impact despite evidence output", async () => {
  const f = fixture();
  f.ports.inspectBundleFile = () => ({ verdicts: [], impacts: [{ reason: "held" }] });
  f.ports.migrationHeld = () => true;
  expect(await inspectRehearsal(f.request, f.ports as never)).toEqual({ ok: false, reason: "migration-holds" });
  expect(readdirSync(f.scratch)).toEqual([]);
});

it("holds when no migration verdict provider is supplied", async () => {
  const f = fixture();
  const { migrationHeld: _omitted, ...ports } = f.ports;
  let consumed = false;
  const withParts = ports.withParts;
  ports.withParts = async (...args) => { consumed = true; return withParts(...args); };
  expect(await inspectRehearsal(f.request, ports as never)).toEqual({ ok: false, reason: "unavailable" });
  expect(consumed).toBe(false);
  expect(readdirSync(f.scratch)).toEqual([]);
});

it("rejects a missing peer before inspecting or writing a bundle", async () => {
  const f = fixture(); let inspected = false;
  f.parts.pop(); f.ports.inspectBundleFile = () => { inspected = true; return { verdicts: [], impacts: [] }; };
  expect(await inspectRehearsal(f.request, f.ports as never)).toEqual({ ok: false, reason: "cohort-incomplete" });
  expect(inspected).toBe(false); expect(readdirSync(f.scratch)).toEqual([]);
});

it("constructs the inspector's version-1 hashes only inside the callback, then deletes the bundle", async () => {
  const f = fixture(); let file = "";
  f.ports.inspectBundleFile = path => {
    file = path; const bundle = JSON.parse(readFileSync(path, "utf8"));
    expect(bundle).toMatchObject({ version: 1, cohort: "alpha", writers: [], stores: [], holders: [], resolutions: [] });
    expect(bundle.parts.map((entry: { sha256: string; content: unknown }) => entry.sha256)).toEqual(
      f.parts.map(part => createHash("sha256").update(`${canonicalScopedJson(part)}\n`).digest("hex")));
    expect(bundle.parts.map((entry: { content: unknown }) => entry.content)).toEqual(f.parts);
    return { verdicts: [], impacts: [] };
  };
  expect(await inspectRehearsal(f.request, f.ports as never)).toEqual({ ok: true });
  expect(file).not.toBe(""); expect(existsSync(file)).toBe(false); expect(readdirSync(f.scratch)).toEqual([]);
});

it("refuses a transfer digest that does not match the assembled part", async () => {
  const f = fixture(); let inspected = false;
  f.ports.withParts = async (_request, _transport, callback) => callback(f.parts.map(content => ({ content, sha256: "f".repeat(64) })), f.scratch);
  f.ports.inspectBundleFile = () => { inspected = true; return { verdicts: [], impacts: [] }; };
  expect(await inspectRehearsal(f.request, f.ports as never)).toEqual({ ok: false, reason: "part-digest" });
  expect(inspected).toBe(false);
});

it("never returns success if the scoped transfer cleanup fails", async () => {
  const f = fixture(); const original = f.ports.withParts;
  f.ports.withParts = async (request, transport, cb) => { await original(request, transport, cb); throw new Error("cleanup-unproved"); };
  const out = io();
  expect(await runRehearsal({ mode: "rehearsal", op: "inspect", request: f.request }, out.sink, f.ports as never)).toBe(1);
  expect(JSON.parse(out.out[0])).toMatchObject({ phase: "rehearsal", outcome: "hold", reason: "cleanup-unproved" });
  expect(readdirSync(f.scratch)).toEqual([]);
});

it("does not expose raw inspection errors or paths and cleans the temporary bundle", async () => {
  const f = fixture(); f.ports.inspectBundleFile = () => { throw new Error(f.root); };
  const out = io();
  expect(await runRehearsal({ mode: "rehearsal", op: "inspect", request: f.request }, out.sink, f.ports as never)).toBe(1);
  expect(out.out.join("")).not.toContain(f.root);
  expect(JSON.parse(out.out[0]).reason).toBe("inspection-failed"); expect(readdirSync(f.scratch)).toEqual([]);
});

it("checks enrolled roots without inspecting remote source paths", async () => {
  const f = fixture(); let invoked = false;
  f.ports.withParts = async () => { invoked = true; return { ok: true }; };
  f.request.sources[1].additional = [{ path: "/remote/external.db", scope: "global" }] as never;
  expect(await inspectRehearsal(f.request, f.ports as never)).toEqual({ ok: true });
  expect(invoked).toBe(true);
  invoked = false; f.request.sources[1].globalRoot = "/wrong";
  expect(await inspectRehearsal(f.request, f.ports as never)).toEqual({ ok: false, reason: "source-mismatch" });
  expect(invoked).toBe(false);
});

it("requires a scratch directory strictly below the trusted root", async () => {
  const f = fixture(); f.request.scratch = f.root;
  f.request.sources.forEach(source => { source.globalRoot = f.root; });
  expect(await inspectRehearsal(f.request, f.ports as never)).toEqual({ ok: false, reason: "request-invalid" });
});

it.each(["part-set", "part-digest", "part-binding"]) ("holds an upstream %s refusal", async code => {
  const f = fixture(); f.ports.withParts = async () => { throw new Error(code); };
  expect(await inspectRehearsal(f.request, f.ports as never)).toEqual({ ok: false, reason: code });
  expect(readdirSync(f.scratch)).toEqual([]);
});

it("produces a local tagged part but refuses to reuse that envelope as a cold bundle", async () => {
  const f = fixture(), file = join(f.scratch, "part.json"); const out = io();
  const ports = { ...f.ports, makePart: async () => {
    const part = { kind: "rehearsal", run: a, machine: a, content: f.parts[0] };
    writeFileSync(file, JSON.stringify(part), { mode: 0o600, flag: "wx" }); return part;
  } };
  expect(await runRehearsal({ mode: "rehearsal", op: "part", machine: a, request: f.request }, out.sink, ports as never)).toBe(0);
  expect(JSON.parse(out.out[0])).toMatchObject({ phase: "rehearsal", outcome: "complete", machine: a });
  expect(() => inspectBundleFile(file)).toThrow();
  expect(readdirSync(f.scratch)).toEqual(["part.json"]);
});

it("refuses untagged and extra-field operations without producing artifacts", async () => {
  const f = fixture(), out = io();
  expect(await runRehearsal({ op: "inspect", request: f.request }, out.sink, f.ports as never)).toBe(2);
  expect(await runRehearsal({ mode: "rehearsal", op: "inspect", request: f.request, apply: true }, out.sink, f.ports as never)).toBe(2);
  expect(readdirSync(f.scratch)).toEqual([]);
});

// Exercise the real collector envelope, transfer verifier and bundle inspector.
it("inspects two independently rooted parts and preserves the verified digests", async () => {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "cohort-real-"));
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const roots = [join(base, "one"), join(base, "two")];
  const agents = roots.map(root => join(root, "agent"));
  const scratches = roots.map(root => join(root, "roam", "preflight", a));
  for (const dir of [...agents, ...scratches]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const machines = [a, b];
  const sources = machines.map((machine, i) => ({ version: 1 as const, machine, globalRoot: roots[i],
    projects: ["z", "a"].map(name => ({ path: join(agents[i], name, "spider.db"), project: join(agents[i], name) })),
    repos: [], transcriptRoots: [join(roots[i], "transcripts")], additional: [] }));
  const request = { run: a, releaseSha256: "a".repeat(64), cohort: "alpha", machines, sources,
    metadataSha256: "b".repeat(64), scratch: scratches[0], writers: [], stores: [], holders: [] };
  const bound = [];
  for (let i = 0; i < 2; i++) {
    const local = { ...request, scratch: scratches[i] };
    writeFileSync(join(scratches[i], "request.json"), JSON.stringify(local), { mode: 0o600 });
    const providers = {
      sealInventory: () => ({ metadataSha256: request.metadataSha256, databases: [] }),
      createBackupGuard: () => ({ run: async () => { throw Error("unused"); } }),
      backupStores: async () => new Map<string, string>(),
      collectRehearsal: (source: typeof sources[number], cohort: string) => ({ kind: "rehearsal" as const,
        machine: source.machine, cohort, content: { version: 1 as const, cohort, machine: source.machine,
          sources: parseSourceList(source), files: [], catalog: null, journal: null,
          machineDirectory: { path: join(roots[i], "roam"), kind: "missing" as const },
          configuration: [], headers: [], childBindings: [], errors: [] } }),
    };
    const other = 1 - i;
    const peer = { machineId: machines[other], globalRoot: roots[other], alias: "peer", node: "/node", pi: "/pi", cli: "/cli", core: "/core" };
    const output = io();
    const partPorts = { site: { globalRoot: roots[i], machineId: machines[i], peers: [peer] }, transportFactory: () => ({}),
      inventory: providers, collectionSite: { globalRoot: roots[i], agentDir: agents[i], registeredStores: [] } };
    expect(await runRehearsal({ mode: "rehearsal", op: "part", machine: machines[i], request: local }, output.sink, partPorts as never)).toBe(0);
    const part = JSON.parse(readFileSync(join(scratches[i], "part.json"), "utf8"));
    const expected = createHash("sha256").update(`${canonicalScopedJson(part.content)}\n`).digest("hex");
    expect(part.digest).toBe(expected);
    bound.push(part);
  }
  const entries = bound.map((part, i) => {
    const bytes = readFileSync(join(scratches[i], "part.json"));
    return { machine: machines[i], bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), digest: part.digest };
  });
  writeFileSync(join(scratches[0], "parts.json"), JSON.stringify({ run: a, releaseSha256: request.releaseSha256, cohort: "alpha", entries }), { mode: 0o600 });
  const peer = { machineId: b, globalRoot: roots[1], alias: "peer", node: "/node", pi: "/pi", cli: "/cli", core: "/core" };
  const route = (machine: string) => ({ resolve: async () => machine, put: async () => {},
    read: async (path: string, max: number) => { const data = readFileSync(path); if (data.length > max) throw Error("too-large"); return data; },
    remove: async (path: string) => { unlinkSync(path); return true; } });
  let inspected = false;
  const ports = { site: { globalRoot: roots[0], machineId: a, peers: [peer] }, transportFactory: () => ({}),
    parts: { peers: async () => [peer], local: { machineId: a, globalRoot: roots[0], route: route(a) },
      route: async () => route(b), confirmAbsent: async (_route: unknown, path: string) =>
        existsSync(path) ? { ok: false as const, reason: "present" } : { ok: true as const } },
    migrationHeld: () => { inspected = true; return false; } };
  expect(await inspectRehearsal(request, ports as never)).toEqual({ ok: true });
  expect(inspected).toBe(true);
  expect(scratches.every(dir => !existsSync(join(dir, "part.json")))).toBe(true);
});

it("refuses an unregistered external database before invoking guarded backup", async () => {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "cohort-safety-"));
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "root"), agent = join(base, "agent"), scratch = join(root, "roam", "preflight", a);
  mkdirSync(scratch, { recursive: true, mode: 0o700 }); mkdirSync(agent, { mode: 0o700 });
  const outside = join(base, "other.db"); writeFileSync(outside, "not a database", { mode: 0o600 });
  const source = { version: 1 as const, machine: a, globalRoot: root, projects: [], repos: [], transcriptRoots: [],
    additional: [{ path: outside, scope: "global" as const }] };
  const request = { run: a, releaseSha256: "a".repeat(64), cohort: "alpha", machines: [a], sources: [source],
    metadataSha256: "b".repeat(64), scratch };
  writeFileSync(join(scratch, "request.json"), JSON.stringify(request), { mode: 0o600 });
  let backedUp = false;
  const providers = { sealInventory: () => ({ metadataSha256: request.metadataSha256, databases: [outside] }),
    createBackupGuard: () => ({ run: async () => {} }), backupStores: async () => { backedUp = true; return new Map<string, string>(); },
    collectRehearsal: () => { throw Error("unexpected"); } };
  await expect(makePart(request, a, providers as never, { globalRoot: root, agentDir: agent, registeredStores: [] })).rejects.toThrow("source-mismatch");
  expect(backedUp).toBe(false);
});
