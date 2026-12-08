import { afterEach, expect, it } from "vitest";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join, posix, relative } from "node:path";
import * as release from "../release-receipt";
import { getProvisionRemoteScript } from "../provision-remote-script";
import { RELEASE_ENTRIES } from "../release-request";
import { fixtureHash, retainedPaneFiles, seedPaneRegistry, writeFixtureSwitchScripts } from "./fixtures/pane-registry-switch";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
type Input = { directory: string; operationId: string; digest: string; owner: { pid: number; bootId: string; start: string } };
type Begin = (input: Input) => { kind: "acquired"; token: string } | { kind: "duplicate"; state: "started" | "finished" | "failed" };
type Finish = (input: Input, token: string, outcome: { state: "finished"; value: { pi: string; cli: string; supervisor: string } } | { state: "failed"; reason: string }) => void;
type Inspect = (input: Omit<Input, "owner">, probe: (owner: Input["owner"]) => "live" | "absent" | "unknown") =>
  { state: "absent" | "started" | "failed"; reason?: string } | { state: "finished"; value: { pi: string; cli: string; supervisor: string } };
const api = release as { beginRelease?: Begin; finishRelease?: Finish; inspectRelease?: Inspect };
function fixture() {
  const scratch = join(process.cwd(), ".spider", "scratch"); mkdirSync(scratch, { recursive: true });
  const directory = mkdtempSync(join(scratch, "release-receipt-")); roots.push(directory);
  return { directory, operationId: "install-1", digest: "a".repeat(64), owner: { pid: 123, bootId: "fixture-boot", start: "42" } };
}
const installed = { pi: "/home/fixture/bin/pi", cli: "/home/fixture/cli.mjs", supervisor: "/home/fixture/supervisor.mjs" };
const script = getProvisionRemoteScript();

const activationCases = ["normal", "unadmitted", "pushed", "absent", "unavailable", "corrupt registry", "unproved pushed root", "changed previous artifact", "registry race",
  "missing stamp", "unterminated stamp", "wrong archive digest", "corrupt bundle", "bad build header", "corrupt setup file", "no receipt"] as const;
function switchoverFixture(fault: typeof activationCases[number] = "normal", controlMode?: string) {
    const { directory: home, digest } = fixture(), npmPrefix = join(home, "prefix"), agentDir = join(home, "agent");
    const globalRoot = join(home, "global"), roam = join(globalRoot, "roam"), machineId = "11111111-1111-4111-8111-111111111111";
    const prefix = join(npmPrefix, "spider-releases", digest), root = join(prefix, "node_modules", "@guru-irl", "spider");
    const prior = join(roam, "active-release.json"), priorShim = join(agentDir, "extensions", "spider.ts");
    function put(file: string, contents: string) {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, contents, { mode: 0o600 });
    }
    const marker = fault === "bad build header" ? "SPIDER_BUILD_ID=invalid" : "SPIDER_BUILD_ID=abcdef1@2026-01-01T00:00:00.000Z v1.2.3";
    const bundle = `// ${marker}\nexport default () => {};\n`;
    for (const name of RELEASE_ENTRIES) put(join(root, name), "fixture");
    put(join(root, "scripts", "extension-shim.mjs"), readFileSync(join(process.cwd(), "scripts", "extension-shim.mjs"), "utf8"));
    put(join(root, "scripts", "intercom-switchover.mjs"), readFileSync(join(process.cwd(), "scripts", "intercom-switchover.mjs"), "utf8"));
    const usesPort = ["normal", "unadmitted", "pushed", "absent", "corrupt registry", "unproved pushed root", "changed previous artifact", "registry race"].includes(fault);
    const controlFile = join(home, "switch-control");
    const setControl = (mode: string) => put(controlFile, mode);
    if (controlMode !== undefined) setControl(controlMode);
    if (usesPort) writeFixtureSwitchScripts(root, fault === "registry race", controlMode === undefined ? undefined : controlFile);
    put(join(root, "dist", "extension.js"), fault === "corrupt bundle" ? bundle + "// changed\n" : bundle);
    const stamp = fault === "unterminated stamp" ? marker : marker + "\n";
    if (fault !== "missing stamp") put(join(root, "dist", "extension.js.ready"), stamp);
    const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
    const setupFiles = RELEASE_ENTRIES.filter(name => name !== posix.join("dist", "extension.js"));
    const hashes = setupFiles.map(name => [name, hash(readFileSync(join(root, name)))]);
    hashes.push([posix.join("dist", "extension.js.ready"), hash(stamp)]);
    const filesSha256 = hash(JSON.stringify(hashes));
    if (fault !== "no receipt") put(join(prefix, ".spider-published.json"), JSON.stringify({ version: 1,
      sha256: fault === "wrong archive digest" ? "b".repeat(64) : digest,
      marker, bundleSha256: hash(bundle), filesSha256 }));
    if (fault === "corrupt setup file") {
      const file = join(root, "scripts", "extension-shim.mjs");
      put(file, readFileSync(file, "utf8") + "\n// changed\n");
    }
    put(join(roam, "machine.json"), JSON.stringify({ machineId }));
    const oldRoot = join(home, "old-release"), settings = join(agentDir, "settings.json");
    put(prior, JSON.stringify(oldRoot)); put(priorShim, "prior shim\n");
    put(settings, '{ "packages": ["npm:pi-intercom"] }\n');
    const pane = fault !== "absent" && (usesPort || fault === "unavailable") ? seedPaneRegistry(globalRoot, oldRoot, fault === "unadmitted" ? fault :
      fault === "pushed" || fault === "unproved pushed root" ? "pushed" : "normal") : undefined;
    if (pane && fault === "corrupt registry") put(pane.registry, '{"version":');
    if (pane && fault === "unproved pushed root") put(join(pane.packageRoot, "dist", "herdr", "viewer.mjs"), "wrong bytes");
    if (pane && fault === "changed previous artifact") put(pane.artifactFiles.at(-1)!, "wrong previous endpoint bytes");
    const run = () => {
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
        input: JSON.stringify({ action: "switchover", operationId: "install-1", machineId, home, globalRoot, agentDir, npmPrefix,
          cli: join(root, "dist", "roam", "cli.mjs"), maximum: 1024 * 1024, chunkBytes: 32 }),
        encoding: "utf8", env: { ...process.env, HOME: home }, timeout: 4000,
      });
      expect(child.status).toBe(0);
      return JSON.parse(child.stdout);
    };
    const journal = join(roam, "switchover-install-1.json");
    return { home, globalRoot, root, oldRoot, prior, priorShim, settings, pane, journal, setControl, put, run };
}

it.each(activationCases)("checks activation against the publication receipt: %s", fault => {
    const { home, globalRoot, root, oldRoot, prior, priorShim, settings, pane, journal, run } = switchoverFixture(fault);
    const artifacts = retainedPaneFiles(pane?.artifactFiles ?? []), originalRegistry = pane && readFileSync(pane.registry, "utf8");
    const entries = fault === "unavailable" ? readdirSync(home, { recursive: true }).sort() : [];
    const protectedFiles = fault === "unavailable" ? [prior, priorShim, settings, pane!.registry] : [];
    const protectedBefore = retainedPaneFiles(protectedFiles);
    const reply = run();
    if (fault === "normal" || fault === "pushed" || fault === "unadmitted" || fault === "absent") {
      const receipt = reply.value;
      const disposition = fault === "pushed" ? "verified-pushed-root" : fault === "absent" ? "absent" : "advanced";
      expect(receipt).toMatchObject({ status: "migration-pending", registry: { disposition } });
      expect(readFileSync(prior, "utf8")).toBe(JSON.stringify(root));
      expect(JSON.parse(readFileSync(journal, "utf8"))).toMatchObject({ state: "done", result: { registry: receipt.registry } });
      if (pane) {
        const next = fault === "pushed" ? pane.packageRoot : root, bytes = pane.before.replace(JSON.stringify(pane.packageRoot), JSON.stringify(next));
        expect(readFileSync(pane.registry, "utf8")).toBe(bytes);
        expect(receipt.registry).toMatchObject({ before: { root: pane.packageRoot, registrySha256: fixtureHash(pane.before) },
          after: { root: next, registrySha256: fixtureHash(bytes) } });
        const masked = pane.before.replace(JSON.stringify(pane.packageRoot), "null");
        expect(receipt.registry.before.endpointEntriesSha256).toBe(fixtureHash(masked));
        expect(receipt.registry.after.endpointEntriesSha256).toBe(fixtureHash(masked));
        const fileProofs = pane.artifactFiles.map((file, i) => [relative(join(globalRoot, "herdr"), file), fixtureHash(artifacts[i].bytes), artifacts[i].mode & 0o7777] as const);
        fileProofs.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
        const artifactHash = fixtureHash(JSON.stringify(fileProofs));
        expect(receipt.registry.before.artifactsSha256).toBe(artifactHash);
        expect(receipt.registry.after.artifactsSha256).toBe(artifactHash);
      } else {
        expect(receipt.registry).toEqual({ disposition: "absent", before: null, after: null });
        expect(existsSync(join(globalRoot, "herdr", "installation.json"))).toBe(false);
      }
    } else {
      const code = fault === "unavailable" ? "registry-transaction-unavailable" : fault === "corrupt registry" ? "pane-registry-unsafe" :
        fault === "unproved pushed root" || fault === "changed previous artifact" ? "pane-registry-unproved" : fault === "registry race" ? "pane-registry-changed" : "published-release-mismatch";
      expect(reply).toMatchObject({ error: code });
      expect(readFileSync(prior, "utf8")).toBe(JSON.stringify(oldRoot));
      expect(readFileSync(priorShim, "utf8")).toBe("prior shim\n");
      expect(readFileSync(settings, "utf8")).toBe('{ "packages": ["npm:pi-intercom"] }\n');
      if (pane) expect(readFileSync(pane.registry, "utf8")).toBe(fault === "registry race"
        ? originalRegistry!.replace('"protocol": 1', '"protocol": 1, "fixtureWriterWon": true') : originalRegistry);
      if (fault === "registry race") expect(JSON.parse(readFileSync(journal, "utf8")).state).toBe("rolled-back");
      else expect(existsSync(journal)).toBe(false);
      if (fault === "unavailable") {
        expect(readdirSync(home, { recursive: true }).sort()).toEqual(entries);
        expect(retainedPaneFiles(protectedFiles)).toEqual(protectedBefore);
      }
    }
    expect(retainedPaneFiles(pane?.artifactFiles ?? [])).toEqual(artifacts);
  }, 5000,
);

it("restores prior deployment metadata without provisioning the older release", () => {
  const f = switchoverFixture("normal", "normal");
  const oldScript = join(f.oldRoot, "scripts", "intercom-switchover.mjs");
  // The prior deployment has no publication receipt or registry port. Its script must not run.
  f.put(oldScript, 'throw new Error("older release loaded during rollback");');
  const metadata = [f.prior, f.priorShim, f.settings], before = metadata.map(file => readFileSync(file));
  expect(f.run()).toMatchObject({ value: { status: "migration-pending", registry: { disposition: "advanced" } } });
  const newer = seedPaneRegistry(f.globalRoot, f.root, "normal", "-newer");
  const artifacts = [oldScript, ...f.pane!.artifactFiles, ...newer.artifactFiles], saved = retainedPaneFiles(artifacts);
  f.setControl("rollback");
  expect(f.run()).toEqual({ kind: "provision", version: 1, value: { status: "rolled-back" } });
  expect(metadata.map(file => readFileSync(file))).toEqual(before);
  expect(readFileSync(newer.registry, "utf8")).toBe(newer.before.replace(JSON.stringify(f.root), JSON.stringify(f.oldRoot)));
  expect(retainedPaneFiles(artifacts)).toEqual(saved);

  const settled = [...metadata, newer.registry, f.journal], checkpoint = retainedPaneFiles(settled);
  expect(f.run()).toMatchObject({ value: { status: "rolled-back" } });
  f.setControl("normal");
  expect(f.run()).toMatchObject({ error: "pane-registry-pending" });
  expect(retainedPaneFiles(settled)).toEqual(checkpoint);
});

it("resumes rollback after the root was restored but activation metadata was not", () => {
  const f = switchoverFixture("normal", "normal");
  expect(f.run()).toMatchObject({ value: { status: "migration-pending" } });
  f.setControl("cut-during-rollback");
  expect(f.run()).toMatchObject({ error: "pane-registry-pending" });
  expect(readFileSync(f.pane!.registry, "utf8")).toBe(f.pane!.before);
  expect(readFileSync(f.prior, "utf8")).toBe(JSON.stringify(f.root));
  const newer = seedPaneRegistry(f.globalRoot, f.oldRoot, "normal", "-after-root-restore");
  const files = [newer.registry, ...newer.artifactFiles], retained = retainedPaneFiles(files);

  f.setControl("rollback");
  expect(f.run()).toMatchObject({ value: { status: "rolled-back" } });
  expect(readFileSync(f.prior, "utf8")).toBe(JSON.stringify(f.oldRoot));
  expect(readFileSync(f.priorShim, "utf8")).toBe("prior shim\n");
  expect(retainedPaneFiles(files)).toEqual(retained);
});

it("undoes a first switch without manufacturing a prior shim or release pointer", () => {
  const f = switchoverFixture("absent", "normal");
  unlinkSync(f.prior); unlinkSync(f.priorShim);
  expect(f.run()).toMatchObject({ value: { status: "migration-pending", registry: { disposition: "absent" } } });
  expect(existsSync(f.prior)).toBe(true);
  expect(existsSync(f.priorShim)).toBe(true);

  f.setControl("rollback");
  expect(f.run()).toMatchObject({ value: { status: "rolled-back" } });
  expect(existsSync(f.prior)).toBe(false);
  expect(existsSync(f.priorShim)).toBe(false);
  expect(existsSync(join(f.globalRoot, "herdr", "installation.json"))).toBe(false);
});

it.each([
  ["lost registry receipt", "pane-registry-pending"],
  ["different registry root", "pane-registry-changed"],
  ["different active release", "pane-registry-pending"],
  ["changed backup", "missing-switchover-backup"],
  ["unproved newer artifact", "pane-registry-unproved"],
] as const)("leaves deployment and admission alone when rollback sees %s", (fault, code) => {
  const lostReceipt = fault === "lost registry receipt";
  const f = switchoverFixture("normal", lostReceipt ? "cut-before-receipt" : "normal");
  expect(f.run()).toMatchObject(lostReceipt ? { error: "pane-registry-pending" } : { value: { status: "migration-pending" } });
  const root = fault === "different registry root" ? join(f.home, "different-release") : f.root;
  const newer = seedPaneRegistry(f.globalRoot, root, "normal", "-newer");
  const backup = f.settings + ".intercom-install-1.bak";
  if (fault === "different active release") f.put(f.prior, JSON.stringify(join(f.home, "different-release")));
  if (fault === "changed backup") f.put(backup, "different checkpoint contents");
  if (fault === "unproved newer artifact") f.put(newer.artifactFiles.at(-1)!, "changed endpoint bytes");
  const files = [f.prior, f.priorShim, f.settings, f.journal, backup, newer.registry, ...newer.artifactFiles], prior = retainedPaneFiles(files);

  f.setControl(lostReceipt ? "normal" : "rollback");
  expect(f.run()).toMatchObject({ error: code });
  expect(retainedPaneFiles(files)).toEqual(prior);
});

it("leaves the winning admission untouched when it changes during the reverse compare-and-set", () => {
  const f = switchoverFixture("normal", "normal");
  expect(f.run()).toMatchObject({ value: { status: "migration-pending" } });
  const newer = seedPaneRegistry(f.globalRoot, f.root, "normal", "-newer");
  const files = [f.prior, f.priorShim, f.settings, ...newer.artifactFiles], before = retainedPaneFiles(files);
  f.setControl("rollback-race");
  expect(f.run()).toMatchObject({ error: "pane-registry-changed" });
  expect(readFileSync(newer.registry, "utf8")).toBe(newer.before.replace('"protocol": 1', '"protocol": 1, "fixtureWriterWon": true'));
  expect(retainedPaneFiles(files)).toEqual(before);
});

it("runs effects once across a concurrent and a completed duplicate launch", () => {
  expect(api.beginRelease).toBeTypeOf("function"); expect(api.finishRelease).toBeTypeOf("function"); expect(api.inspectRelease).toBeTypeOf("function");
  const f = fixture(), first = api.beginRelease!(f); expect(first.kind).toBe("acquired");
  const started = JSON.parse(readFileSync(join(f.directory, "release-receipt.json"), "utf8")); expect(started.state).toBe("started");
  expect(api.beginRelease!(f)).toMatchObject({ kind: "duplicate", state: "started" });
  let effects = 0; if (first.kind === "acquired") { effects++; api.finishRelease!(f, first.token, { state: "finished", value: installed }); }
  expect(api.beginRelease!(f)).toMatchObject({ kind: "duplicate", state: "finished" });
  expect(api.inspectRelease!(f, () => "absent")).toEqual({ state: "finished", value: installed });
  expect(effects).toBe(1);
}, 5000);

it("retains structured npm diagnostics in the private receipt but omits them from observations", () => {
  const f = fixture(), first = release.beginRelease(f);
  if (first.kind !== "acquired") throw new Error("release not acquired");
  const diagnostic = { step: "release", exitCode: 1, signal: null, npmCode: "E404", packageName: "onnxruntime-node" } as const;
  release.finishRelease(f, first.token, { state: "failed", reason: "npm-install-failed", diagnostic });
  const receiptFile = join(f.directory, "release-receipt.json");
  expect(JSON.parse(readFileSync(receiptFile, "utf8"))).toMatchObject({ state: "failed", reason: "npm-install-failed", diagnostic });
  expect(release.inspectRelease(f, () => "absent")).toEqual({ state: "failed", reason: "npm-install-failed" });
}, 5000);

it("stores timeout evidence and rejects other extra diagnostic fields", () => {
  const f = fixture(), first = release.beginRelease(f);
  if (first.kind !== "acquired") throw new Error("release not acquired");
  const diagnostic = { step: "pi", exitCode: null, signal: "SIGKILL", npmCode: null, packageName: null, timedOut: true } as const;
  for (const invalid of [{ ...diagnostic, timedOut: false }, { ...diagnostic, timedOut: "yes" }, { ...diagnostic, extra: true }]) {
    expect(() => release.finishRelease(f, first.token, { state: "failed", reason: "npm-install-failed", diagnostic: invalid } as never))
      .toThrow(expect.objectContaining({ code: "invalid-release-receipt" }));
  }
  release.finishRelease(f, first.token, { state: "failed", reason: "npm-install-failed", diagnostic });
  expect(JSON.parse(readFileSync(join(f.directory, "release-receipt.json"), "utf8")).diagnostic).toEqual(diagnostic);
  expect(release.inspectRelease(f, () => "absent")).toEqual({ state: "failed", reason: "npm-install-failed" });
}, 5000);

it("refuses oversized or unrelated npm diagnostics in a receipt", () => {
  const f = fixture(), first = release.beginRelease(f);
  if (first.kind !== "acquired") throw new Error("release not acquired");
  expect(() => release.finishRelease(f, first.token, { state: "failed", reason: "npm-install-failed", stderrTail: "x".repeat(2049) } as never))
    .toThrow(expect.objectContaining({ code: "invalid-release-receipt" }));
  expect(() => release.finishRelease(f, first.token, { state: "failed", reason: "command-failed", stderrTail: "unexpected" } as never))
    .toThrow(expect.objectContaining({ code: "invalid-release-receipt" }));
  const diagnostic = { step: "pi", exitCode: 1, signal: null, npmCode: "E404", packageName: "example" };
  for (const invalid of [
    { ...diagnostic, npmCode: "EUNTRUSTED" },
    { ...diagnostic, packageName: "https://box-1.invalid/private" },
    { ...diagnostic, packageName: "bad%2fpackage" },
    { ...diagnostic, packageName: "a".repeat(215) },
    { ...diagnostic, step: "other" },
    { ...diagnostic, signal: "SIGTERM" },
    { ...diagnostic, output: "fixture-private" },
  ]) {
    expect(() => release.finishRelease(f, first.token, { state: "failed", reason: "npm-install-failed", diagnostic: invalid } as never))
      .toThrow(expect.objectContaining({ code: "invalid-release-receipt" }));
  }
  expect(release.inspectRelease(f, () => "live")).toEqual({ state: "started" });
}, 5000);

it("bounds even a maximum-length structured npm diagnostic", () => {
  const f = fixture(), first = release.beginRelease(f);
  if (first.kind !== "acquired") throw new Error("release not acquired");
  const diagnostic = { step: "release", exitCode: 255, signal: null, npmCode: "ECONNREFUSED", packageName: "a".repeat(214) } as const;
  release.finishRelease(f, first.token, { state: "failed", reason: "npm-install-failed", diagnostic });
  const stored = JSON.parse(readFileSync(join(f.directory, "release-receipt.json"), "utf8"));
  expect(stored.diagnostic).toEqual(diagnostic);
  expect(Buffer.byteLength(JSON.stringify(stored.diagnostic), "utf8")).toBeLessThanOrEqual(400);
}, 5000);

it("trusts a terminal receipt while a same-ID duplicate briefly holds another lock", () => {
  expect(api.beginRelease).toBeTypeOf("function"); expect(api.finishRelease).toBeTypeOf("function"); expect(api.inspectRelease).toBeTypeOf("function");
  const f = fixture(), first = api.beginRelease!(f);
  if (first.kind === "acquired") api.finishRelease!(f, first.token, { state: "finished", value: installed });
  writeFileSync(join(f.directory, "release.lock"), JSON.stringify({ version: 1, operationId: f.operationId, digest: f.digest, owner: f.owner,
    token: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }), { mode: 0o600 });
  expect(api.inspectRelease!(f, () => "live")).toEqual({ state: "finished", value: installed });
  expect(api.beginRelease!(f)).toMatchObject({ kind: "duplicate", state: "finished" });
}, 5000);

it("recovers an interrupted atomic lock publication without replacing its owner", () => {
  expect(api.beginRelease).toBeTypeOf("function"); expect(api.inspectRelease).toBeTypeOf("function");
  const f = fixture(); api.beginRelease!(f);
  const temporary = join(f.directory, ".release-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.tmp");
  linkSync(join(f.directory, "release.lock"), temporary);
  expect(api.inspectRelease!(f, () => "live")).toEqual({ state: "started" });
  expect(existsSync(temporary)).toBe(false);
}, 5000);

it("refuses an operation ID reused with different release arguments", () => {
  expect(api.beginRelease).toBeTypeOf("function"); expect(api.inspectRelease).toBeTypeOf("function");
  const f = fixture(); api.beginRelease!(f);
  const changed = { ...f, digest: "b".repeat(64) };
  expect(() => api.beginRelease!(changed)).toThrow(expect.objectContaining({ code: "release-arguments-changed" }));
  expect(() => api.inspectRelease!(changed, () => "live")).toThrow(expect.objectContaining({ code: "release-arguments-changed" }));
}, 5000);

it("does not replace a finished receipt when the installer exits during observation", () => {
  expect(api.beginRelease).toBeTypeOf("function"); expect(api.finishRelease).toBeTypeOf("function"); expect(api.inspectRelease).toBeTypeOf("function");
  const f = fixture(), first = api.beginRelease!(f); expect(first.kind).toBe("acquired");
  const result = api.inspectRelease!(f, () => {
    if (first.kind === "acquired") api.finishRelease!(f, first.token, { state: "finished", value: installed });
    return "absent";
  });
  expect(result).toEqual({ state: "finished", value: installed });
  expect(JSON.parse(readFileSync(join(f.directory, "release-receipt.json"), "utf8")).state).toBe("finished");
}, 5000);

it("turns a proved mid-install crash into a durable failure without replaying effects", () => {
  expect(api.beginRelease).toBeTypeOf("function"); expect(api.inspectRelease).toBeTypeOf("function");
  const f = fixture(); let effects = 0; const first = api.beginRelease!(f); if (first.kind === "acquired") effects++;
  expect(api.inspectRelease!(f, () => "unknown")).toMatchObject({ state: "started" });
  expect(api.inspectRelease!(f, () => "absent")).toEqual({ state: "failed", reason: "installer-interrupted" });
  expect(JSON.parse(readFileSync(join(f.directory, "release-receipt.json"), "utf8"))).toMatchObject({ state: "failed", reason: "installer-interrupted" });
  expect(api.beginRelease!(f)).toMatchObject({ kind: "duplicate", state: "failed" });
  expect(effects).toBe(1);
}, 5000);

it("reconciles a crash between lock creation and the started receipt", () => {
  expect(api.beginRelease).toBeTypeOf("function"); expect(api.inspectRelease).toBeTypeOf("function");
  const f = fixture(); api.beginRelease!(f); unlinkSync(join(f.directory, "release-receipt.json"));
  expect(api.inspectRelease!(f, () => "live")).toMatchObject({ state: "started" });
  expect(api.inspectRelease!(f, () => "absent")).toEqual({ state: "failed", reason: "installer-interrupted" });
  expect(api.beginRelease!(f)).toMatchObject({ kind: "duplicate", state: "failed" });
}, 5000);
