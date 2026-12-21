import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { deployFakes, fixtureBuild } from "./deploy-fakes";
import { recoverOutcome, type SettleContext } from "../deploy-action";
import { privateBytes } from "../fleet-observe";
import { actionId, artifactPath, canonicalJson, encodeRequest, encodeReceipt, parseReceipt, type Request, type WireReceipt } from "../deploy-wire";
import { openRun, transition, workerPins, type FleetSpec } from "../fleet-record";
import { foldReceipt, pinnedRequest } from "../fleet-step";

const birth = vi.hoisted(() => vi.fn<() => string | null>());
vi.mock("@spider/herdr/jobs/handoff", () => ({ processStartIdentity: birth }));
vi.mock("@spider/herdr/sessions/id-lock", () => ({ localBootId: async () => "boot-1" }));
const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const json = (value: unknown) => Buffer.from(canonicalJson(value));
const ref = (name: string, b: Buffer) => ({ name, bytes: b.length, sha256: sha(b) });
function put(file: string, bytes: Buffer) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
}
async function interrupted(mode: string) {
  const fake = deployFakes(), target = fake.site.machine, id = randomUUID(), d = sha("release");
  const root = mkdtempSync(join(realpathSync(tmpdir()), "recovery-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const site = { ...fake.site, root, role: "hub" as const, runDir: join(root, "runs") };
  const spec: FleetSpec = {
    version: 2, run: id, hub: target, archiveSha256: d, ...workerPins(id, { [target]: d }), rosterSha256: d, drainBudgetMs: 120000,
    readyAt: Date.now() - 1000, releaseSha256: d, schema: 1, runtime: "node", build: fixtureBuild, machines: [target], homes: [], scopeSha256: d, authoritySha256: d, settings: { [target]: d }
  };
  const dir = join(site.runDir, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const initial = await openRun(dir, spec), action = actionId(id, target, "preflight", initial.specSha256, 0);
  const run = await transition(dir, 0, { kind: "intent", step: "preflight", action, target });
  const q = pinnedRequest(run, { target, step: "preflight", operationId: action });
  const file = (slot: string, name: string) => artifactPath(site, id, action, slot, name);
  put(join(dir, "outbox", `${action}.json`), encodeRequest(q));
  put(file("in", "spec.json"), json(spec));
  put(file("act", "request.json"), encodeRequest(mode === "request" ? { ...q, nonce: randomUUID() } : q));
  put(file("act", "started.json"), json({ pid: 123, birth: "original" }));
  birth.mockImplementation(() => {
    if (mode === "unprovable") throw Error();
    return mode === "live" ? "original" : mode === "reuse" ? "other" : null;
  });
  const facts = { run: id, step: q.step, revision: q.revision, settingsSha256: d, rosterSha256: d, compatible: true };
  const claim = Buffer.from(canonicalJson({ ...facts, specSha256: q.specSha256 }) + "\n");
  put(file("act", "claim.json"), claim);
  const receipt: WireReceipt = {
    version: 1, run: id, machine: target, action, role: "act", nonce: q.nonce, boot: fake.clock.boot,
    workerSha256: d, outcome: "success", effectSha256: sha(claim), artifacts: [ref("claim.json", claim)]
  };
  if (mode === "nonce") receipt.nonce = randomUUID();
  if (mode === "worker") receipt.workerSha256 = sha("other");
  if (mode === "boot") receipt.boot = "other";
  if (mode === "failed" || mode === "unknown") {
    receipt.outcome = mode;
    delete receipt.effectSha256;
  }
  const raw = encodeReceipt(receipt);
  if (mode !== "missing") put(file("act", "receipt.json"), mode === "tampered" ? Buffer.concat([raw, Buffer.from(" ")]) : raw);
  const launched: Request[] = [];
  let reply: WireReceipt | undefined;
  const ctx: SettleContext = {
    site, verify: async () => ({ ok: true }), stage: { archiveSha256: d, workerSha256: d, node: { path: "/node", sha256: d }, manifest: { artifact: { name: "tree.json", sha256: d, bytes: 1 }, from: spec.bootstrap[target] } },
    local: {
      async startJob(_, request) {
        launched.push(request);
        if (mode === "delayed") return { state: "unknown", reason: "pending" };
        const bytes = json({ request, boot: fake.clock.boot, facts });
        put(file(`observe-${request.nonce.replaceAll("-", "")}`, "observation.json"), bytes);
        reply = { ...receipt, role: "observe", nonce: request.nonce, artifacts: [ref("observation.json", bytes)], effectSha256: mode === "disagree" ? d : sha(claim) };
        return { state: "unknown", reason: "pending" };
      }, async readReceipt(_, request) { return request.role === "observe" && reply ? { state: "receipt", receipt: reply } : { state: "unknown", reason: "pending" }; }
    }
  };
  return { q, ctx, run, launched };
}

test.each(["live", "gone", "reuse", "failed", "unknown", "tampered", "missing", "request", "boot", "worker", "nonce", "unprovable", "disagree"])("missing exit: %s", async mode => {
  const { run, q, ctx, launched } = await interrupted(mode);
  const event = await recoverOutcome(run, q, ctx);
  const success = mode === "gone" || mode === "reuse";
  const kind = success ? "success" : mode === "live" ? "observe" : mode === "failed" ? "failed" : "hold";
  expect(event).toMatchObject({ kind, action: q.action });
  if (mode === "missing" || mode === "tampered") expect(event).toMatchObject({ reason: "receipt-invalid" });
  expect(launched.map(r => r.role)).toEqual(success || mode === "disagree" ? ["observe"] : []);
  if (launched.length) expect(launched[0].nonce).not.toBe(q.nonce);
  await foldReceipt(run, event);
  expect((await openRun(run.directory)).targets[0].history).toMatchObject([{ result: { kind, action: q.action } }]);
});

test("a fresh readback may not have written its start record yet", async () => {
  const { run, q, ctx, launched } = await interrupted("delayed");
  expect(await recoverOutcome(run, q, ctx)).toMatchObject({ kind: "observe" });
  expect(await recoverOutcome(run, q, ctx)).toMatchObject({ kind: "observe" });
  expect(launched.map(r => r.role)).toEqual(["observe"]);
});

test("never promote an apparent receipt while its original owner is live", async () => {
  const { run, q, ctx, launched } = await interrupted("live");
  const raw = privateBytes(artifactPath(ctx.site, q.run, q.action, "act", "receipt.json"), 65536);
  const jobs = ctx.local!, read = jobs.readReceipt;
  jobs.readReceipt = async (s, r, k) => k === "act" ? { state: "receipt", receipt: parseReceipt(raw) } : read(s, r, k);
  expect(await recoverOutcome(run, q, ctx)).toMatchObject({ kind: "observe" });
  expect(launched).toEqual([]);
});
