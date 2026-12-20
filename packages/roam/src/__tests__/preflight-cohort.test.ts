import { expect, it, onTestFinished } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalScopedJson } from "@spider/db-core/roam/scoped-prefix";
import { inspectBundleFile } from "../ledger-upgrade-inventory";
import { inspectRehearsal, runRehearsal } from "../preflight-cohort";

const a = "11111111-1111-4111-8111-111111111111";
const b = "22222222-2222-4222-8222-222222222222";
function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "cohort-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const scratch = join(root, "scratch"); mkdirSync(scratch, { mode: 0o700 });
  const request = { run: a, releaseSha256: "a".repeat(64), cohort: "alpha", machines: [a, b],
    sources: [a, b].map(machine => ({ version: 1 as const, machine, globalRoot: scratch, projects: [], repos: [], transcriptRoots: [], additional: [] })),
    metadataSha256: "b".repeat(64), scratch, writers: [], stores: [], holders: [] };
  const parts = [a, b].map(machine => ({ version: 1, machine, cohort: "alpha" }));
  const ports = { site: { globalRoot: root, machineId: a, peers: [{ machineId: b }] },
    transportFactory: () => ({}),
    withParts: async (_r: unknown, _t: unknown, cb: (parts: { version: number; machine: string; cohort: string }[], directory: string) => Promise<unknown>) => cb(parts, scratch),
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

it("rejects external and linked source paths before collection", async () => {
  const f = fixture(); let invoked = false;
  f.ports.withParts = async () => { invoked = true; return { ok: true }; };
  f.request.sources[0].globalRoot = f.root;
  expect(await inspectRehearsal(f.request, f.ports as never)).toEqual({ ok: false, reason: "request-invalid" });
  symlinkSync(f.root, join(f.scratch, "link")); f.request.sources[0].globalRoot = join(f.scratch, "link");
  expect(await inspectRehearsal(f.request, f.ports as never)).toEqual({ ok: false, reason: "request-invalid" });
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
