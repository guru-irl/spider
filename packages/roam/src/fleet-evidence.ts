import { createHash } from "node:crypto";
import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { FleetEvent, FleetRun, Reason } from "./fleet-record.js";
import { jobExit } from "./deploy-wire.js";
import { strictFleetJson, validJob, type Observation } from "./fleet-observe.js";
import type { Job } from "./maintenance-jobs.js";

export type Receipt = import("./fleet-record.js").Effect & { version: 1; run: string; revision: number; at: number; digest: string; owner: import("./fleet-record.js").Owner | null; reference: string; exit: number };
const machine = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha = /^[0-9a-f]{64}$/;

function readReceipt(root: string, name: string): unknown {
  const inbox = join(root, "inbox");
  const dir = lstatSync(inbox);
  if (!dir.isDirectory() || (dir.mode & 0o077) !== 0 || (process.getuid && dir.uid !== process.getuid()) || realpathSync(inbox) !== join(realpathSync(root), "inbox")) throw Error("receipt-invalid");
  const file = join(inbox, name);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077) !== 0 || (process.getuid && st.uid !== process.getuid()) || st.size > 65536) throw Error("receipt-invalid");
    const data = Buffer.alloc(st.size + 1);
    let read = 0, count: number;
    while (read < data.length && (count = readSync(fd, data, read, data.length - read, null)) > 0) read += count;
    if (read !== st.size || fstatSync(fd).size !== st.size) throw Error("receipt-invalid");
    return strictFleetJson(data.subarray(0, read));
  } finally { closeSync(fd); }
}

export function verifyReceipt(run: FleetRun, input: unknown, observed: Observation | null, snapshot?: readonly Job[]): FleetEvent {
  const selection = input as { target?: string; action?: string; reference?: string | null } | null;
  if (!selection || typeof selection.target !== "string" || !machine.test(selection.target) || typeof selection.action !== "string" || !sha.test(selection.action)) throw Error("receipt-invalid");
  const entries = run.targets.flatMap(t => t.history).filter(e => e.intent.target === selection.target && e.intent.action === selection.action && (e.result === null || e.result.kind === "observe"));
  if (entries.length !== 1) throw Error("receipt-invalid");
  const entry = entries[0];
  const event = (kind: "hold" | "observe" | "failed", reason: Reason): FleetEvent => ({ ...entry.intent, kind, reason });
  const name = `${selection.target}.${selection.action}.json`;
  if (selection.reference === null) return event("observe", "missing-reply");
  if (selection.reference !== name) return event("hold", "receipt-invalid");
  let receipt: Receipt;
  try { receipt = readReceipt(run.directory, name) as Receipt; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return event("observe", "missing-reply");
    return event("hold", "receipt-invalid");
  }
  if (!receipt || receipt.version !== 1 || receipt.run !== run.spec.run || receipt.target !== entry.intent.target || receipt.action !== entry.intent.action || receipt.step !== entry.intent.step || receipt.session !== entry.intent.session || receipt.reference !== name || receipt.revision !== entry.revision || !Number.isSafeInteger(receipt.at) || receipt.at < entry.intentAt || !Number.isSafeInteger(receipt.exit) || !sha.test(receipt.digest)) return event("hold", "receipt-invalid");
  if (!entry.intent.session && receipt.owner !== null) return event("hold", "receipt-invalid");
  if (entry.intent.session && entry.intent.step === "verify" && receipt.owner !== null) return event("hold", "receipt-invalid");
  if (entry.intent.session && entry.intent.step !== "adoption" && entry.intent.step !== "verify") {
    const home = run.spec.homes.find(h => h.machine === entry.intent.target && h.sessionId === entry.intent.session);
    if (!home || !sameOwner(receipt.owner, home.owner)) return event("hold", "receipt-invalid");
  }
  if (receipt.exit === jobExit.failed) return event("failed", "explicit-failure");
  if (receipt.exit !== jobExit.success) return event("observe", "unknown-effect");
  if (!observed) return event("observe", "observation-missing");
  if (observed.target !== selection.target || observed.action !== selection.action || !Number.isSafeInteger(observed.at) || observed.at < entry.intentAt || receipt.digest !== observed.digest || !run.spec.machines.includes(entry.intent.target)) return event("hold", "evidence-conflict");
  const facts = observed.facts as Facts;
  if (!facts || typeof facts !== "object" || Array.isArray(facts) || Object.keys(facts).some(k => !factKeys.has(k))) return event("hold", "evidence-conflict");
  try {
    if (createHash("sha256").update(canonical(facts) + "\n").digest("hex") !== observed.digest) return event("hold", "evidence-conflict");
  } catch { return event("hold", "evidence-conflict"); }
  if (facts.run === undefined || facts.step === undefined || facts.revision === undefined) return event("observe", "observation-missing");
  if (facts.run !== run.spec.run || facts.step !== entry.intent.step || facts.revision !== entry.revision || facts.specSha256 !== run.specSha256) return event("hold", "evidence-conflict");
  if (facts.settingsSha256 !== undefined && facts.settingsSha256 !== run.spec.settings[entry.intent.target]) return event("hold", "settings-mismatch");
  const step = entry.intent.step;
  if (step === "install") {
    if (facts.releaseSha256 === undefined || facts.filesSha256 === undefined || facts.native === undefined || facts.launchSha256 === undefined) return event("observe", "observation-missing");
    if (facts.releaseSha256 !== run.spec.releaseSha256 || !sha.test(facts.filesSha256) || !facts.native || facts.native.ok !== true || facts.native.launchSha256 !== facts.launchSha256 || !sha.test(facts.launchSha256)) return event("hold", "evidence-conflict");
  }
  if (step === "pause" || step === "resume") {
    // The caller must supply the independently validated pre-pause snapshot.
    if (!Array.isArray(facts.jobs) || snapshot === undefined) return event("observe", "observation-missing");
    if (!Array.isArray(snapshot) || !snapshot.every(validJob) || !facts.jobs.every(validJob) ||
        new Set(snapshot.map(job => job.label)).size !== snapshot.length ||
        new Set(facts.jobs.map(job => job.label)).size !== facts.jobs.length || facts.jobs.length !== snapshot.length)
      return event("hold", "evidence-conflict");
    for (const before of snapshot) {
      const current = facts.jobs.find(job => job.label === before.label)!;
      if (!current || current.mode !== before.mode || current.definitionSha256 !== before.definitionSha256 || current.node !== before.node ||
          current.active && current.path !== before.path ||
          (step === "pause" ? current.active : current.active !== before.active ||
            (before.active && current.active && (current.pid === before.pid || current.birth === before.birth))))
        return event("hold", "evidence-conflict");
    }
  }
  if (step === "verify" || step === "adoption") {
    if (!Array.isArray(facts.homes) || facts.censusAt === undefined || (step === "verify" && !facts.health)) return event("observe", "observation-missing");
    if (!Number.isSafeInteger(facts.censusAt) || facts.censusAt < entry.intentAt || facts.censusAt > Date.now() || Date.now() - facts.censusAt > 120000) return event("hold", "stale");
    if (step === "verify" && (facts.health?.doctor !== "ok" || facts.health?.status !== "ok" || facts.health?.sync !== "ok")) return event("hold", "health-failed");
    const site = run.targets.find(t => t.target === entry.intent.target)!;
    const expected = run.spec.homes.filter(h => h.machine === entry.intent.target);
    if (facts.homes.length !== expected.length || new Set(facts.homes.map(h => h?.sessionId)).size !== expected.length) return event("hold", "evidence-conflict");
    for (const home of expected) {
      const current = facts.homes.find(h => h?.sessionId === home.sessionId);
      if (!current || current.machine !== home.machine || current.epoch !== home.epoch || current.role !== home.role) return event("hold", "owner-drift");
      if (step === "verify") {
        if (current.build !== home.build || current.owner !== null) return event("hold", "evidence-conflict");
      } else {
        if (site.abort && !site.abort.affected.includes(home.sessionId)) {
          if (!sameOwner(current.owner,home.owner) || current.build !== home.build) return event("hold","owner-drift");
          continue;
        }
        if (entry.intent.session !== home.sessionId && !site.history.some(e => e.intent.step === "adoption" &&
          e.intent.session === home.sessionId && e.result?.kind === "success")) {
          if (current.owner !== null || current.build !== home.build) return event("hold","owner-drift");
          continue;
        }
        if (current.build !== (site.abort ? home.build : run.spec.build)) return event("hold", "build-mismatch");
        if (home.owner !== null && !validOwner(home.owner) || !validOwner(current.owner)) return event("hold", "owner-drift");
        const retained = facts.retain?.sessionId === home.sessionId && facts.retain?.authoritySha256 === run.spec.authoritySha256 && facts.retain?.pid === current.owner.pid && facts.retain?.birth === current.owner.birth && home.build === run.spec.build && sameOwner(current.owner, home.owner);
        if (home.owner && (current.owner.pid === home.owner.pid || current.owner.birth === home.owner.birth) && !retained) return event("hold", "owner-drift");
      }
      if (entry.intent.session === home.sessionId && !sameOwner(receipt.owner, current.owner)) return event("hold", "owner-drift");
    }
    if (entry.intent.session && !expected.some(h => h.sessionId === entry.intent.session)) return event("hold", "owner-drift");
  } else if (entry.intent.session) {
    const home = run.spec.homes.find(h => h.machine === entry.intent.target && h.sessionId === entry.intent.session);
    if (!home || !sameOwner(receipt.owner, home.owner)) return event("hold", "owner-drift");
  } else if (receipt.owner !== null) return event("hold", "owner-drift");
  return { ...entry.intent, kind: "success", digest: receipt.digest };
}

type Home = import("./fleet-record.js").Home;
type Facts = { run?: string; step?: string; revision?: number; specSha256?: string; releaseSha256?: string; settingsSha256?: string; filesSha256?: string; launchSha256?: string; native?: { ok: boolean; launchSha256: string }; health?: { doctor: string; sync: string; status: string }; censusAt?: number; homes?: Home[]; jobs?: Job[]; retain?: { sessionId: string; pid: number; birth: string; authoritySha256: string } };
const factKeys = new Set(["run", "step", "revision", "specSha256", "releaseSha256", "settingsSha256", "filesSha256", "shimSha256", "pointerSha256", "launchSha256", "native", "health", "censusAt", "homes", "jobs", "retain"]);
function validOwner(owner: Home["owner"]): owner is NonNullable<Home["owner"]> { return !!owner && Number.isSafeInteger(owner.pid) && owner.pid > 0 && typeof owner.birth === "string" && owner.birth.length > 0; }
function sameOwner(a: Home["owner"], b: Home["owner"]): boolean { return a === null ? b === null : !!a && !!b && a.pid === b.pid && a.birth === b.birth; }
function canonical(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isSafeInteger(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value) return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  throw Error("invalid facts");
}
