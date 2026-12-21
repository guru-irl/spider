import { piSessionId } from "./deploy-session-fixture";
import { createHash } from "node:crypto";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { parseInstallInputs, publishBox, publishReplacements, observeReplacements, readInstallStage, readPublicationMaterials, expectedJobs, writeJobReplacements, localReplacementArtifacts, localReplacementFiles, type InstallInputs, type InstallRef, type PublicationDriver, type ReplacementPorts } from "../deploy-box";
import { canonicalJson, type Job, type Request, type Stage } from "../deploy-wire";
import { renderSupervisorUnit } from "../systemd";
import { deployFakes } from "./deploy-fakes";

const run = "00000000-0000-4000-8000-000000000001";
const one = "1".repeat(64), two = "2".repeat(64);
const ref = (name: string) => ({ artifact: { name, sha256: one, bytes: 42 }, from: { run, action: two, slot: "in" } });
const input = () => ({
  version: 1, archiveSha256: one, stage: ref("tree.json"), node: ref("node.json"), priorTree: ref("prior-tree.json"),
  approval: ref("approval.json"), manifest: ref("manifest.json"), platforms: ref("platforms.json"), roster: ref("roster.json"),
  inhibition: { prior: ref("external.json"), journal: ref("journal.json") }, strictness: "compatible",
  route: { socket: "/site/core.sock", coreId: "core-1" }, shimSha256: two,
  before: { unit: one, shim: one, launcher: one, link: one, pointer: one, tree: one },
  peers: [{ machine: "00000000-0000-4000-8000-000000000002", outcome: "installed", proof: ref("proof.json"), beforeSha256: one }],
});

it("accepts only well-formed bound inputs and distinct proved peer outcomes", () => {
  expect(parseInstallInputs(input())).toEqual(input());
  const { priorTree: _tree, ...withoutPriorTree } = input();
  expect(() => parseInstallInputs(withoutPriorTree)).toThrow();
  expect(() => parseInstallInputs({ ...input(), priorTree: ref("untrusted.json") })).toThrow();
  expect(() => parseInstallInputs({ ...input(), before: { ...input().before, tree: two } })).toThrow();
  const extra = { ...input(), unexpected: true };
  expect(() => parseInstallInputs(extra)).toThrow();
  expect(() => parseInstallInputs({ ...input(), shimSha256: "BAD" })).toThrow();
  expect(() => parseInstallInputs({ ...input(), stage: { ...ref("tree.json"), from: { run, action: two, slot: "../act" } } })).toThrow();
  expect(() => parseInstallInputs({ ...input(), route: { socket: "/site/../wrong", coreId: "core" } })).toThrow();
  expect(() => parseInstallInputs({ ...input(), peers: [input().peers[0], input().peers[0]] })).toThrow();
  expect(() => parseInstallInputs({ ...input(), peers: [{ ...input().peers[0], proof: null }] })).toThrow();
  const continuation = { ...input(), prior: { journal: ref("replacement.json"), observation: ref("replacement-observation.json") } };
  expect(parseInstallInputs(continuation)).toEqual(continuation);
  expect(() => parseInstallInputs({ ...continuation, prior: { journal: continuation.prior.journal } })).toThrow();
});


it("reopens the exact staged manifest and node pin from their original action", async () => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "install-stage-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const site = { ...deployFakes().site, root, runDir: join(root, "roam/deploy/runs"), agentDir: join(root, "agent") };
  const directory = join(site.runDir, run, two, "in"); mkdirSync(directory, { recursive: true, mode: 0o700 });
  const tree = Buffer.from('{"version":1}'), node = Buffer.from(`{"path":"/runtime/node","sha256":"${two}"}`);
  writeFileSync(join(directory, "tree.json"), tree, { mode: 0o600 });
  writeFileSync(join(directory, "node.json"), node, { mode: 0o600 });
  const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
  const reference = (name: string, data: Buffer) => ({ artifact: { name, bytes: data.length, sha256: digest(data) }, from: { run, action: two, slot: "in" } });
  const source = input(), { peers: _peers, ...base } = source;
  const pins: InstallInputs = { ...parseInstallInputs(base), stage: reference("tree.json", tree), node: reference("node.json", node) };
  const q = { version: 1, run, action: "3".repeat(64), parent: run, ordinal: 1, revision: 1, intentAt: 1,
    step: "install", verb: "install", role: "act", target: site.machine, nonce: "00000000-0000-4000-8000-000000000003",
    specSha256: one, workerSha256: digest(tree), inputsSha256: null, input: { name: "spec.json", sha256: one, bytes: 42 } } satisfies Request;
  expect(await readInstallStage(site, q, pins)).toEqual({ archiveSha256: one, workerSha256: digest(tree),
    node: { path: "/runtime/node", sha256: two }, manifest: pins.stage });
  await expect(readInstallStage(site, { ...q, role: "other" as Request["role"] }, pins)).rejects.toThrow();
  const nodeDir = join(site.runDir, run, two, "act"); mkdirSync(nodeDir, { mode: 0o700 });
  writeFileSync(join(nodeDir, "node.json"), node, { mode: 0o600 });
  const independent = { ...pins, node: { ...pins.node, from: { ...pins.node.from, slot: "act" } } };
  expect((await readInstallStage(site, q, independent)).node).toEqual({ path: "/runtime/node", sha256: two });
  writeFileSync(join(nodeDir, "node.json"), Buffer.alloc(node.length));
  await expect(readInstallStage(site, q, independent)).rejects.toThrow();
});

it("reopens approved publication materials at their authenticated same-run origins", async () => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "install-materials-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const site = { ...deployFakes().site, root, runDir: join(root, "roam/deploy/runs"), agentDir: join(root, "agent") };
  const dir = join(site.runDir, run, two, "in"); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex"), encode = (x: unknown) => Buffer.from(canonicalJson(x));
  const manifest = encode({ version: 1, archiveSha256: one, entries: [] });
  const platforms = encode({ version: 1, archiveSha256: one, manifestSha256: hash(manifest), platforms: [] });
  const approval = encode({ version: 1, attempt: run, archiveSha256: one, manifestSha256: hash(manifest),
    platformsSha256: hash(platforms), hub: site.machine, peers: [], controller: piSessionId(1) });
  const priorTree = encode({ version: 1, entries: [{ path: "package.json", kind: "file", sha256: one, mode: 0o600, exec: false }] });
  const jobs = [{ mode: "supervisor-v0", label: "spider-roam-supervisor-v0.service", definitionSha256: one,
    node: "/node", path: "/workspace", active: false, pid: null, birth: null }], roster = encode({ jobs });
  const save = (name: string, bytes: Buffer) => {
    writeFileSync(join(dir, name), bytes, { mode: 0o600 });
    return { artifact: { name, bytes: bytes.length, sha256: hash(bytes) }, from: { run, action: two, slot: "in" } };
  };
  const pins = { ...input(), approval: save("approval.json", approval), manifest: save("manifest.json", manifest),
    platforms: save("platforms.json", platforms), roster: save("roster.json", roster), priorTree: save("prior-tree.json", priorTree),
    before: { ...input().before, tree: hash(priorTree) } };
  const q = { version: 1, run, action: "3".repeat(64), parent: run, ordinal: 1, revision: 1, intentAt: 1,
    step: "install", verb: "install", role: "act", target: site.machine, nonce: "00000000-0000-4000-8000-000000000003",
    specSha256: one, workerSha256: one, inputsSha256: null, input: { name: "spec.json", sha256: one, bytes: 42 } } satisfies Request;
  const materials = await readPublicationMaterials(site, q, parseInstallInputs(pins));
  expect(materials.priorTree).toEqual(JSON.parse(priorTree.toString())); expect(materials.jobs).toEqual(jobs);
  expect(JSON.parse(materials.record.toString()).approvalSha256).toBe(hash(approval));
  writeFileSync(join(dir, "manifest.json"), Buffer.alloc(manifest.length));
  await expect(readPublicationMaterials(site, q, parseInstallInputs(pins))).rejects.toThrow();
});

it("replaces only verified private file and link values", async () => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "install-files-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "unit"), link = join(root, "spider");
  writeFileSync(file, "old", { mode: 0o600 }); symlinkSync("/old/cli", link);
  const fs = localReplacementFiles({ unit: { path: file, kind: "file", mode: 0o600 }, link: { path: link, kind: "symlink" } });
  const encoded = (text: string) => Buffer.from(text).toString("base64");
  const apply = async (name: string, before: string | null, after: string | null) => {
    const op = await fs.prepare(name, before, after); try { op.commit(); } finally { op.abort(); }
  };
  expect(await fs.read("unit")).toBe(encoded("old"));
  await expect(apply("unit", encoded("other"), encoded("new"))).rejects.toThrow();
  expect(readFileSync(file, "utf8")).toBe("old");
  await apply("unit", encoded("old"), encoded("new"));
  await apply("link", encoded("/old/cli"), encoded("/new/cli"));
  expect(readFileSync(file, "utf8")).toBe("new"); expect(readlinkSync(link)).toBe("/new/cli");
  chmodSync(file, 0o620); await expect(fs.read("unit")).rejects.toThrow();
  chmodSync(file, 0o600); linkSync(file, join(root, "hardlink"));
  await expect(fs.read("unit")).rejects.toThrow();
});

it("persists replacement evidence privately without overwriting an existing artifact", async () => {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "install-artifact-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const site = { ...deployFakes().site, root, runDir: join(root, "roam/deploy/runs"), agentDir: join(root, "agent") };
  const action = "3".repeat(64), directory = join(site.runDir, run, action, "act");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const q = { version: 1, run, action, parent: run, ordinal: 1, revision: 1, intentAt: 1,
    step: "install", verb: "install", role: "act", target: site.machine, nonce: "00000000-0000-4000-8000-000000000003",
    specSha256: one, workerSha256: one, inputsSha256: null, input: { name: "spec.json", sha256: one, bytes: 42 } } satisfies Request;
  const ports = localReplacementArtifacts(site), bytes = Buffer.from('{"version":1}');
  const ref = await ports.save(q, "replacement.json", bytes);
  expect(ref.from).toEqual({ run, action, slot: "act" });
  expect(await ports.load(ref)).toEqual(bytes);
  await expect(ports.save(q, "replacement.json", Buffer.from("different"))).rejects.toThrow();
  expect(readFileSync(join(directory, "replacement.json"))).toEqual(bytes);
});

function publicationFixture(crashAfter: number) {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, "publish-box-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const fake = deployFakes(), site = { ...fake.site, root, runDir: join(root, "runs"), agentDir: join(root, "agent") };
  const original = parseInstallInputs(Object.fromEntries(Object.entries(input()).filter(([key]) => key !== "peers")));
  const plan = [
    { name: "shim", before: "old shim", after: "new shim" },
    { name: "unit", before: "old unit", after: "new unit" },
    { name: "pointer", before: "old package", after: "new package" },
  ];
  for (const change of plan) writeFileSync(join(root, change.name), change.before, { mode: 0o600 });
  const artifacts = new Map<string, Buffer>(), references = new Map<string, InstallRef>();
  const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  let count = 0, crashed = false, starts = 0;
  const q = (action: string, ordinal: number): Request => ({ version: 1, run, action, parent: run, ordinal, revision: ordinal,
    intentAt: 1, step: "install", verb: "install", role: "act", target: site.machine,
    nonce: "00000000-0000-4000-8000-000000000003", specSha256: one, workerSha256: one,
    inputsSha256: null,
    input: { name: "spec.json", sha256: one, bytes: 42 } });
  const ports: ReplacementPorts = {
    async read(name) { return readFileSync(join(root, name), "utf8"); },
    async prepare(name, before, after) {
      expect(readFileSync(join(root, name), "utf8")).toBe(before);
      if (after === null) throw Error("unexpected delete");
      const temp = join(root, `${name}.new`);
      writeFileSync(temp, after, { flag: "wx", mode: 0o600 });
      let pending = true;
      return { commit() { renameSync(temp, join(root, name)); pending = false; },
        abort() { if (pending) rmSync(temp); } };
    },
    async gate() { if (fake.manager.active || !fake.manager.inhibited) starts++; },
    async step(_request, _ordinal, _expected, work) {
      await work();
      if (!crashed && ++count === crashAfter) { crashed = true; throw Error("synthetic interruption"); }
    },
    async save(request, name, bytes) {
      const slot = request.role === "act" ? "act" : `observe-${request.nonce.replaceAll("-", "")}`;
      const key = `${request.action}/${slot}/${name}`;
      if (artifacts.has(key)) throw Error("duplicate artifact");
      artifacts.set(key, Buffer.from(bytes));
      const result = { artifact: { name, bytes: bytes.length, sha256: hash(bytes) }, from: { run, action: request.action, slot } };
      references.set(key, result); return result;
    },
    async load(ref) {
      const bytes = artifacts.get(`${ref.from.action}/${ref.from.slot}/${ref.artifact.name}`);
      if (!bytes || bytes.length !== ref.artifact.bytes || hash(bytes) !== ref.artifact.sha256) throw Error("evidence-conflict");
      return Buffer.from(bytes);
    },
  };
  fake.manager.active = false; fake.manager.inhibited = true;
  const first = q("3".repeat(64), 1), next = q("4".repeat(64), 2);
  const observe = async () => {
    const journal = references.get(`${first.action}/act/replacement.json`)!;
    const observer = { ...first, role: "observe" as const, nonce: "00000000-0000-4000-8000-000000000004" };
    const observation = await observeReplacements(site, observer, journal, ports);
    return { journal, observation };
  };
  return { root, site, original, plan, ports, first, next, observe, starts: () => starts };
}

it("derives the new inactive supervisor definition without changing its other settings", async () => {
  const f = publicationFixture(99), oldProgram = "/runtime/old/supervisor.mjs", newProgram = "/runtime/new/supervisor.mjs";
  const unit = renderSupervisorUnit({ node: "/old/node", supervisor: oldProgram, coreUnit: "spider-core.service", globalRoot: f.site.root, mode: "v0" });
  const newUnit = renderSupervisorUnit({ node: "/new/node", supervisor: newProgram, coreUnit: "spider-core.service", globalRoot: f.site.root, mode: "v0" });
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const prior: Job = { mode: "supervisor-v0", label: "spider-roam-supervisor-v0.service", definitionSha256: sha(unit),
    node: "/old/node", path: "/workspace", active: false, pid: null, birth: null };
  const stage: Stage = { archiveSha256: one, workerSha256: one, node: { path: "/new/node", sha256: two }, manifest: ref("tree.json") };
  const ports = { async definition() { return unit; }, async program() { return newProgram; } };
  expect(await expectedJobs(f.site, [prior], stage, ports)).toEqual([{ ...prior, node: "/new/node", definitionSha256: sha(newUnit) }]);
  await expect(expectedJobs(f.site, [prior], stage, { ...ports, async definition() { return unit + "# drift\n"; } })).rejects.toThrow();
});

it("records replacement job digests only after the new definition is read back", async () => {
  const f = publicationFixture(99);
  const prior: Job = { mode: "supervisor-v0", label: "spider-roam-supervisor-v0.service", definitionSha256: one,
    node: "/node", path: "/old", active: false, pid: null, birth: null };
  const expected: Job = { ...prior, definitionSha256: two, path: "/new" };
  await expect(writeJobReplacements(f.site, f.first, [prior], [expected], async () => one, f.ports.save)).rejects.toThrow();
  const ref = await writeJobReplacements(f.site, f.first, [prior], [expected], async () => two, f.ports.save);
  const bytes = await f.ports.load(ref), data = JSON.parse(bytes.toString());
  expect(ref.artifact.name).toBe("replacements.json");
  expect(data).toEqual({ version: 1, run, action: f.first.action,
    replacements: [{ kind: "systemd-service", id: prior.label, priorSha256: one, newSha256: two }] });
  expect(bytes.toString()).toBe(canonicalJson(data));
});

it("returns a canonical empty replacements artifact when no definitions change", async () => {
  const f = publicationFixture(99), ref = await writeJobReplacements(f.site, f.first, [], [], async () => { throw Error("unexpected"); }, f.ports.save);
  expect(ref.artifact.name).toBe("replacements.json");
  const bytes = await f.ports.load(ref), value = { version: 1, run, action: f.first.action, replacements: [] };
  expect(bytes.toString()).toBe(canonicalJson(value));
});

it.each([false, true])("publishes a box pointer only after the injected fresh gate, allowed=%s", async allowed => {
  const f = publicationFixture(99), calls: string[] = [];
  const stage: Stage = { archiveSha256: f.original.archiveSha256, workerSha256: f.first.workerSha256,
    node: { path: "/node", sha256: one }, manifest: f.original.stage };
  const driver: PublicationDriver = {
    readInputs(_site, _q, parse) { calls.push("inputs"); return parse(f.original); },
    async readStage() { calls.push("stage"); return stage; },
    async materials() { return { record: Buffer.from("record"), priorTree: {}, jobs: [] }; },
    async verifyStage() { calls.push("verify-stage"); return { ok: true }; },
    async beforePublish() { calls.push("gate"); if (!allowed) throw Error("gate-refused"); },
    async prepare() {
      return { plan: [{ name: "pointer", before: "old package", after: "new package", publication: true }], replacements: f.ports,
        jobPorts: { async definition() { throw Error("unexpected"); }, async program() { throw Error("unexpected"); } },
        async verifyTarget() { calls.push("verify-target"); }, async verifyFinal() { calls.push("final"); }, async readJob() { throw Error("unexpected"); } };
    },
  };
  const result = publishBox(f.site, f.first, driver);
  if (allowed) { const claim = await result; expect(claim.name).toBe("publication.json"); }
  else await expect(result).rejects.toThrow("gate-refused");
  expect(readFileSync(join(f.root, "pointer"), "utf8")).toBe(allowed ? "new package" : "old package");
  expect(calls.indexOf("verify-target")).toBeLessThan(calls.indexOf("gate"));
  expect(calls.includes("final")).toBe(allowed); expect(f.starts()).toBe(0);
});

it("holds without publishing when the fresh beforePublish check refuses", async () => {
  const f = publicationFixture(99), events: string[] = [];
  const pointer = [{ name: "pointer", before: "old package", after: "new package", publication: true }];
  const ports = { ...f.ports,
    async beforePublish(site: unknown, prior: unknown, from: unknown, journal: unknown, route: unknown, at: unknown) {
      events.push("gate");
      expect([site, prior, from, journal, route, at]).toEqual([f.site, f.original.inhibition.prior.artifact,
        f.original.inhibition.prior.from, f.original.inhibition.journal, f.original.route, { run, action: f.first.action, slot: "act" }]);
      throw Error("gate-refused");
    },
    async prepare(name: string, before: string | null, after: string | null) {
      const op = await f.ports.prepare(name, before, after); events.push("prepared");
      return { commit() { events.push("publish"); op.commit(); }, abort() { op.abort(); } };
    },
  };
  await expect(publishReplacements(f.site, f.first, f.original, pointer, ports)).rejects.toThrow("gate-refused");
  expect(events).toEqual(["prepared", "gate"]); expect(readFileSync(join(f.root, "pointer"), "utf8")).toBe("old package");
});

it.each([false, true])("runs the fresh gate immediately before a prepared file pointer, allowed=%s", async allowed => {
  const f = publicationFixture(99), path = join(f.root, "pointer"), calls: string[] = [];
  const encoded = (text: string) => Buffer.from(text).toString("base64");
  const files = localReplacementFiles({ pointer: { path, kind: "file", mode: 0o600 } });
  const ports: ReplacementPorts = { ...f.ports, ...files,
    async beforePublish() {
      calls.push("gate"); expect(readFileSync(path, "utf8")).toBe("old package");
      if (!allowed) throw Error("gate-refused");
    },
    async prepare(name, before, after) {
      const op = await files.prepare(name, before, after); calls.push("prepared");
      return { commit() { calls.push("commit"); op.commit(); }, abort() { op.abort(); } };
    },
  };
  const result = publishReplacements(f.site, f.first, f.original,
    [{ name: "pointer", before: encoded("old package"), after: encoded("new package"), publication: true }], ports);
  if (allowed) await result; else await expect(result).rejects.toThrow("gate-refused");
  expect(calls).toEqual(allowed ? ["prepared", "gate", "commit"] : ["prepared", "gate"]);
  expect(readFileSync(path, "utf8")).toBe(allowed ? "new package" : "old package");
  expect(readdirSync(f.root).filter(name => name.startsWith(".spider-"))).toEqual([]);
});

it("uses one fresh publication check for two consecutive publication effects", async () => {
  const f = publicationFixture(99); let gates = 0;
  const ports: ReplacementPorts = { ...f.ports, async beforePublish() { if (++gates > 1) throw Error("duplicate gate"); } };
  await publishReplacements(f.site, f.first, f.original, [
    { name: "unit", before: "old unit", after: "new unit", publication: true },
    { name: "pointer", before: "old package", after: "new package", publication: true },
  ], ports);
  expect(gates).toBe(1);
  expect(readFileSync(join(f.root, "pointer"), "utf8")).toBe("new package");
});

it("leaves a failed sibling unchanged after a completed peer update", async () => {
  const f = publicationFixture(99), ports: ReplacementPorts = { ...f.ports, async beforePublish() {},
    async prepare(name, before, after) {
      if (name === "pointer") return f.ports.prepare(name, before, after);
      let started = false;
      return { commit() { started = true; }, abort() {}, async wait() {
        expect(started).toBe(true);
        if (name === "unit") throw Error("peer-failed");
        const op = await f.ports.prepare(name, before, after); try { op.commit(); } finally { op.abort(); }
      } };
    } };
  await expect(publishReplacements(f.site, f.first, f.original, [
    { name: "pointer", before: "old package", after: "new package", publication: true },
    { name: "shim", before: "old shim", after: "new shim" }, { name: "unit", before: "old unit", after: "new unit" },
  ], ports)).rejects.toThrow("peer-failed");
  expect(readFileSync(join(f.root, "shim"), "utf8")).toBe("new shim");
  expect(readFileSync(join(f.root, "unit"), "utf8")).toBe("old unit");
});

it.each([1, 2, 3])("continues a proved prefix in a new action after replacement %i", async stopped => {
  const f = publicationFixture(stopped);
  await expect(publishReplacements(f.site, f.first, f.original, f.plan, f.ports)).rejects.toThrow("synthetic interruption");
  const prior = await f.observe();
  const resumed: InstallInputs = { ...f.original, prior };
  await publishReplacements(f.site, f.next, resumed, f.plan, f.ports);
  expect(["shim", "unit", "pointer"].map(name => readFileSync(join(f.root, name), "utf8"))).toEqual(["new shim", "new unit", "new package"]);
  expect(f.starts()).toBe(0);
});

it("holds if the observed middle file or the pinned stage changes before continuation", async () => {
  const f = publicationFixture(1);
  await expect(publishReplacements(f.site, f.first, f.original, f.plan, f.ports)).rejects.toThrow("synthetic interruption");
  const prior = await f.observe();
  writeFileSync(join(f.root, "unit"), "unexpected");
  await expect(publishReplacements(f.site, f.next, { ...f.original, prior }, f.plan, f.ports)).rejects.toThrow();
  expect(readFileSync(join(f.root, "pointer"), "utf8")).toBe("old package");
  writeFileSync(join(f.root, "unit"), "old unit");
  await expect(publishReplacements(f.site, f.next, { ...f.original, shimSha256: one, prior }, f.plan, f.ports)).rejects.toThrow();
  expect(f.starts()).toBe(0);
});
