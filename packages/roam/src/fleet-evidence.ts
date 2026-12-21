import { createHash } from "node:crypto";
import { join } from "node:path";
import { presenceBuild, workerFor, type FleetEvent, type FleetRun, type Reason } from "./fleet-record.js";
import { canonicalJson, encodeRequest, jobExit, type Request, type Phase } from "./deploy-wire.js";
import { matchesReadback, privateBytes, publishEvidence, strictFleetJson, validJob, type Observation } from "./fleet-observe.js";
import type { Job } from "./maintenance-jobs.js";

export type Receipt = import("./fleet-record.js").Effect & { version: 1; run: string; revision: number; at: number; digest: string; owner: import("./fleet-record.js").Owner | null; reference: string; exit: number; boot:string; nonce:string; workerSha256:string };
const machine = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha = /^[0-9a-f]{64}$/;

// The driver records independent inputs before granting an action. They are
// never learned from the result, including on a later invocation.
export type ExpectedEffect = {
  generation:number; jobs?:readonly Job[]; selectionSha256?:string;
  filesSha256?:string; shimSha256?:string; pointerSha256?:string; launchSha256?:string;
};
export function pinExpected(dir:string,q:Request,expected:ExpectedEffect):void {
  encodeRequest(q);
  if (!sha.test(q.action) || q.role !== "act") throw Error("receipt-invalid");
  publishEvidence(join(dir,`${q.action}.expected`),Buffer.from(canonicalJson({q,expected})));
}
export function expectedEffect(dir:string,q:Request):ExpectedEffect {
  if (!sha.test(q.action)) throw Error("receipt-invalid");
  const saved = strictFleetJson(privateBytes(join(dir,`${q.action}.expected`),1048576)) as {q:Request;expected:ExpectedEffect};
  if (canonicalJson(saved.q) !== canonicalJson(q) || !Number.isSafeInteger(saved.expected.generation) || saved.expected.generation < 0) throw Error("receipt-invalid");
  return saved.expected;
}
export function effectDigest(facts:Readonly<Record<string,unknown>>):string {
  const {censusAt,...stable} = facts;
  return createHash("sha256").update(canonicalJson(stable)+"\n").digest("hex");
}
const disk = ["filesSha256","pointerSha256","shimSha256","launchSha256"] as const;
const required = {
  preflight:["rosterSha256","compatible"], stage:["archiveSha256","workerSha256"],
  pause:["jobs"], stop:["quiet","homes","censusAt"], install:[...disk,"native","releaseSha256"],
  verify:[...disk,"native","releaseSha256","homes","censusAt"], resume:["jobs"], health:["health"],
  restart:["homes","censusAt","selectionSha256"], adoption:["homes","censusAt","selectionSha256"], finish:["restored","homes","censusAt"],
} satisfies Record<Phase,readonly (keyof Facts)[]>;

export function verifyReceipt(run: Pick<FleetRun,"directory"|"spec"|"specSha256"|"targets">, input: unknown, observed: Observation | null, snapshot?: readonly Job[], checkedAt:number=Date.now()): FleetEvent {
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
  try { receipt = strictFleetJson(privateBytes(join(run.directory,"inbox",name),65536)) as Receipt; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return event("observe", "missing-reply");
    return event("hold", "receipt-invalid");
  }
  const keys = ["version","run","revision","at","digest","owner","reference","exit","boot","nonce","workerSha256",...Object.keys(entry.intent)];
  if (!receipt || Object.keys(receipt).length !== keys.length || keys.some(k=>!Object.hasOwn(receipt,k))) return event("hold","receipt-invalid");
  if (receipt.version !== 1 || receipt.run !== run.spec.run || receipt.target !== entry.intent.target || receipt.action !== entry.intent.action || receipt.step !== entry.intent.step || receipt.session !== entry.intent.session || receipt.reference !== name || receipt.revision !== entry.revision || !Number.isSafeInteger(receipt.at) || receipt.at < entry.intentAt || !Number.isSafeInteger(receipt.exit) || !sha.test(receipt.digest)) return event("hold", "receipt-invalid");
  let worker: string;
  try { worker = workerFor(run,entry.intent.target); } catch { return event("hold","evidence-conflict"); }
  if (receipt.nonce !== entry.nonce || receipt.workerSha256 !== worker || typeof receipt.boot !== "string" || !receipt.boot || receipt.at > checkedAt) return event("hold","receipt-invalid");
  const migrationStop = run.spec.version===3 && entry.intent.step==='stop';
  if (migrationStop && (!entry.intent.session || receipt.owner!==null)) return event('hold','receipt-invalid');
  if (!entry.intent.session && receipt.owner !== null) return event("hold", "receipt-invalid");
  if (entry.intent.session && entry.intent.step === "verify" && receipt.owner !== null) return event("hold", "receipt-invalid");
  if (!migrationStop && entry.intent.session && entry.intent.step !== "adoption" && entry.intent.step !== "restart" && entry.intent.step !== "verify") {
    const home = run.spec.homes.find(h => h.machine === entry.intent.target && h.sessionId === entry.intent.session);
    if (!home || !sameOwner(receipt.owner, home.owner)) return event("hold", "receipt-invalid");
  }
  if (receipt.exit === jobExit.failed) return event("failed", "explicit-failure");
  if (receipt.exit !== jobExit.success) return event("observe", "unknown-effect");
  if (!observed) return event("observe", "observation-missing");
  if (observed.target !== selection.target || observed.action !== selection.action || !Number.isSafeInteger(observed.at) || observed.at < entry.intentAt || observed.at > checkedAt || checkedAt-observed.at > 120000 || !run.spec.machines.includes(entry.intent.target)) return event("hold", "evidence-conflict");
  const facts:Facts = observed.facts;
  if (!facts || typeof facts !== "object" || Array.isArray(facts) || Object.keys(facts).some(k => !factKeys.has(k))) return event("hold", "evidence-conflict");
  try {
    if (createHash("sha256").update(canonicalJson(facts) + "\n").digest("hex") !== observed.digest) return event("hold", "evidence-conflict");
  } catch { return event("hold", "evidence-conflict"); }
  if (facts.run === undefined || facts.step === undefined || facts.revision === undefined) return event("observe", "observation-missing");
  if (facts.run !== run.spec.run || facts.step !== entry.intent.step || facts.revision !== entry.revision || facts.specSha256 !== run.specSha256) return event("hold", "evidence-conflict");
  if (effectDigest(observed.facts) !== receipt.digest) return event("hold","evidence-conflict");
  if (facts.settingsSha256 !== undefined && facts.settingsSha256 !== run.spec.settings[entry.intent.target]) return event("hold", "settings-mismatch");
  const step = entry.intent.step;
  if (facts.censusAt !== undefined && (!Number.isSafeInteger(facts.censusAt) || facts.censusAt < entry.intentAt || facts.censusAt > checkedAt || checkedAt-facts.censusAt > 120000)) return event("hold","stale");
  if (facts.settingsSha256 === undefined || required[step].some(k=>!Object.hasOwn(facts,k))) return event("observe","observation-missing");
  if (Object.hasOwn(facts,"retain")) return event("hold","owner-drift");
  const q:Request = {version:1,...entry.intent,run:run.spec.run,parent:run.spec.run,ordinal:entry.ordinal,role:"act",verb:step,
    nonce:entry.nonce,revision:entry.revision,intentAt:entry.intentAt,specSha256:run.specSha256,workerSha256:worker,inputsSha256:entry.inputsSha256 ?? null,
    input:{name:"spec.json",sha256:run.specSha256,bytes:Buffer.byteLength(canonicalJson(run.spec))}};
  let expected:ExpectedEffect;
  try {
    if (!matchesReadback(run.directory,q,observed,receipt.boot,checkedAt)) return event("hold","evidence-conflict");
    expected = step === "preflight" || step === "stage" ? {generation:0} : expectedEffect(run.directory,q);
  } catch { return event("hold","evidence-conflict"); }
  if (step !== "preflight" && step !== "stage" && facts.generation !== expected.generation) return event("hold","stale");
  if (step === "preflight" && (facts.compatible !== true || facts.rosterSha256 !== run.spec.rosterSha256)) return event("hold","incompatible");
  if (step === "stage" && (facts.archiveSha256 !== run.spec.archiveSha256 || facts.workerSha256 !== worker)) return event("hold","evidence-conflict");
  if (step === "stop" && !migrationStop && facts.quiet !== true || step === "finish" && facts.restored !== true) return event("hold","evidence-conflict");
  if (step === "health" && (facts.health?.doctor !== "ok" || facts.health.status !== "ok" || facts.health.sync !== "ok")) return event("hold","health-failed");
  if ((step === "restart" || step === "adoption") && (!facts.selectionSha256 || facts.selectionSha256 !== expected.selectionSha256)) return event("hold","owner-drift");
  if (step === "install" || step === "verify") {
    if (facts.releaseSha256 !== run.spec.releaseSha256 || !facts.native?.ok || facts.native.launchSha256 !== facts.launchSha256 ||
        disk.some(k=>!facts[k] || facts[k] !== expected[k])) return event("hold","evidence-conflict");
  }
  if (snapshot && expected.jobs && canonicalJson(snapshot) !== canonicalJson(expected.jobs)) return event("hold","evidence-conflict");
  snapshot ??= expected.jobs;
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
            (before.active && current.active && (current.birth === before.birth))))
        return event("hold", "evidence-conflict");
    }
  }
  if (step === "verify" || step === "adoption" || step === "restart" || step === "stop" || step === "finish") {
    if (!Array.isArray(facts.homes) || facts.censusAt === undefined) return event("observe", "observation-missing");
    const site = run.targets.find(t => t.target === entry.intent.target)!;
    const expected = run.spec.homes.filter(h => h.machine === entry.intent.target);
    if (facts.homes.length !== expected.length || new Set(facts.homes.map(h => h?.sessionId)).size !== expected.length) return event("hold", "evidence-conflict");
    if (migrationStop && facts.quiet!==facts.homes.every(h=>h?.owner===null)) return event('hold','evidence-conflict');
    for (const home of expected) {
      const current = facts.homes.find(h => h?.sessionId === home.sessionId);
      if (!current || current.machine !== home.machine || current.epoch !== home.epoch || current.role !== home.role) return event("hold", "owner-drift");
      if (step === "verify" || step === "stop") {
        const remaining=migrationStop && home.sessionId!==entry.intent.session && !site.history.some(e=>e.revision<entry.revision &&
          e.intent.step==='stop' && e.intent.session===home.sessionId && e.result?.kind==='success');
        if (current.build!==home.build || !sameOwner(current.owner,remaining?home.owner:null)) return event('hold','evidence-conflict');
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
        if (current.build !== (site.abort ? home.build : presenceBuild(run.spec.build))) return event("hold", "build-mismatch");
        if (home.owner !== null && !validOwner(home.owner) || !validOwner(current.owner)) return event("hold", "owner-drift");
        if (current.owner.birth === home.owner?.birth) return event("hold", "owner-drift");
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
type Facts = {
  run?:string; step?:Phase; revision?:number; specSha256?:string; generation?:number;
  compatible?:boolean; quiet?:boolean; restored?:boolean;
  rosterSha256?:string; archiveSha256?:string; workerSha256?:string; selectionSha256?:string;
  releaseSha256?:string; settingsSha256?:string; filesSha256?:string;
  shimSha256?:string; pointerSha256?:string; launchSha256?:string;
  native?:{ok:boolean;launchSha256:string}; health?:{doctor:string;sync:string;status:string};
  censusAt?:number; homes?:Home[]; jobs?:Job[];
};
const factKeys = new Set(["generation","compatible","quiet","restored","rosterSha256","archiveSha256","workerSha256","selectionSha256","run", "step", "revision", "specSha256", "releaseSha256", "settingsSha256", "filesSha256", "shimSha256", "pointerSha256", "launchSha256", "native", "health", "censusAt", "homes", "jobs", "retain"]);
function validOwner(owner: Home["owner"]): owner is NonNullable<Home["owner"]> { return !!owner && Number.isSafeInteger(owner.pid) && owner.pid > 0 && typeof owner.birth === "string" && owner.birth.length > 0; }
function sameOwner(a: Home["owner"], b: Home["owner"]): boolean { return a === null ? b === null : !!a && !!b && a.pid === b.pid && a.birth === b.birth; }
