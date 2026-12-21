import { createHash } from "node:crypto";
import type { DeployRoute } from "../deploy-route-types";
import { artifactPath, canonicalJson, encodeRequest, parseRequest, encodeReceipt, parseReceipt, type Artifact, type Provider, type Request, type Site, type WireReceipt } from "../deploy-wire";

export type DeployFakes = {
  site:Site; provider:Provider;
  route:DeployRoute;
  processes:Map<number,{birth:string;running:boolean}>;
  manager:{active:boolean;inhibited:boolean};
  clock:{now():number;advance(ms:number):void;boot:string};
  failure:{drop:boolean;outcome:WireReceipt["outcome"];offline:boolean};
  effects:string[]; claims:Map<string,Artifact>; local:Map<string,Buffer>; remote:Map<string,Buffer>;
};

const BOX_ID = "00000000-0000-4000-8000-000000000002";

export function deployFakes():DeployFakes {
  const site:Site = {root:"/synthetic",agentDir:"/synthetic/agent",machine:BOX_ID,role:"box",runDir:"/synthetic/runs"};
  const processes = new Map<number,{birth:string;running:boolean}>();
  const manager = {active:true,inhibited:false};
  let at = 1000;
  const clock = {now:() => at,advance:(ms:number) => {at += ms;},boot:"boot-1"};
  const failure = {drop:false,outcome:"success" as WireReceipt["outcome"],offline:false};
  const effects:string[] = [], claims = new Map<string,Artifact>();
  const provider:Provider = {
    async act(_,q) {
      if (claims.has(q.action)) throw Error("duplicate-effect");
      effects.push(q.action);
      const bytes = Buffer.from(canonicalJson({action:q.action,target:q.target,step:q.step}));
      const ref = {name:"claim.json",bytes:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex")};
      claims.set(q.action,ref);
      return ref;
    },
    async observe(_,q,nonce) {
      const facts = {run:q.run,step:q.step,revision:q.revision,specSha256:q.specSha256};
      return {target:q.target,action:q.action,job:nonce,at:clock.now(),facts,digest:createHash("sha256").update(canonicalJson(facts)+"\n").digest("hex")};
    },
  };
  const local = new Map<string,Buffer>(), remote = new Map<string,Buffer>();
  const nonces = new Set<string>(), running = new Set<string>(), inputs = new Set<string>();
  const slotFor = (q:Request) => q.role === "act" ? "act" : `observe-${q.nonce.replaceAll("-","")}`;
  const unavailable = {state:"unknown",reason:"unavailable"} as const;
  const pending = {state:"unknown",reason:"pending"} as const;
  const peer = {machineId:site.machine,globalRoot:site.root,alias:"box.invalid",node:"/node",pi:"/pi",cli:"/cli",core:"/core"};
  async function execute(q:Request) {
    const role = q.role;
    const artifacts:Artifact[] = [];
    let outcome = failure.outcome, effectSha256:string|undefined;
    if (outcome === "success") {
      if (role === "act") {
        const ref = claims.get(q.action) ?? await provider.act(site,q);
        artifacts.push(ref); effectSha256 = ref.sha256;
      } else {
        const observation = await provider.observe(site,q,q.nonce);
        if (effects.includes(q.action)) effectSha256 = observation.digest;
        else outcome = "unknown";
      }
    }
    return encodeReceipt({version:1,run:q.run,action:q.action,role,nonce:q.nonce,machine:site.machine,boot:clock.boot,
      workerSha256:q.workerSha256,outcome,artifacts,...(effectSha256 ? {effectSha256} : {})});
  }
  const route:DeployRoute = {
    async runShort() { throw Error("unsupported-command"); },
    async confirmProbeAbsent(path) { return !failure.offline && !remote.has(path); },
    async startJob(target,input,stage,verify) {
      try {
        const bytes = encodeRequest(input), q = parseRequest(bytes), slot = slotFor(q);
        const key = artifactPath(site,q.run,q.action,slot,"request.json");
        if (failure.offline || target.machine !== site.machine || q.target !== site.machine || remote.has(key) ||
            q.role === "observe" && nonces.has(q.nonce)) return unavailable;
        if (stage.workerSha256 !== q.workerSha256) return {state:"unknown",reason:"stage-unverified"};
        remote.set(key,bytes);
        nonces.add(q.nonce);
        if (!(await verify(route,peer,target,stage)).ok) return {state:"unknown",reason:"stage-unverified"};
        running.add(key);
        try {
          const receipt = await execute(q);
          if (failure.drop) return unavailable;
          remote.set(artifactPath(site,q.run,q.action,slot,"receipt.json"),receipt);
          return pending;
        } finally { running.delete(key); }
      } catch { return unavailable; }
    },
    async readReceipt(target,q,slot) {
      try {
        if (failure.offline || target.machine !== site.machine || q.target !== site.machine || slot !== slotFor(q)) return unavailable;
        const key = artifactPath(site,q.run,q.action,slot,"request.json"), saved = remote.get(key);
        if (!saved) return {state:"absent"};
        if (!saved.equals(encodeRequest(q))) return unavailable;
        if (running.has(key)) return {state:"in-flight",started:{pid:42,birth:"linux:123"}};
        const bytes = remote.get(artifactPath(site,q.run,q.action,slot,"receipt.json"));
        if (!bytes) return pending;
        const receipt = parseReceipt(bytes);
        if (receipt.outcome === "unknown" || receipt.boot !== clock.boot || receipt.machine !== q.target ||
            receipt.workerSha256 !== q.workerSha256 || receipt.run !== q.run || receipt.action !== q.action ||
            receipt.role !== q.role || receipt.nonce !== q.nonce) return unavailable;
        return {state:"receipt",receipt};
      } catch { return unavailable; }
    },
    async transfer(direction,run,action,slot,ref,file,limit) {
      if (direction === "put" && slot !== "in" && !(slot === "inputs" && ref.name === "inputs.json")) throw Error("invalid-input");
      const key = artifactPath(site,run,action,slot,ref.name);
      const bytes = direction === "put" ? local.get(file) : remote.get(key);
      if (!bytes || bytes.length !== ref.bytes || bytes.length > limit || createHash("sha256").update(bytes).digest("hex") !== ref.sha256) throw Error("transfer-mismatch");
      if (direction === "put") {
        const input = `${run}/${action}/${slot}`;
        if (inputs.has(input)) throw Error("slot-exists");
        inputs.add(input);
        remote.set(key,Buffer.from(bytes));
      } else local.set(file,Buffer.from(bytes));
    },
    async probe() {
      return {
        async resolve() {return failure.offline ? null : site.machine;},
        async put(path,bytes) {remote.set(path,Buffer.from(bytes));},
        async read(path,max) {
          const bytes = remote.get(path);
          if (!bytes || bytes.length > max) throw Error("transfer-size");
          return Buffer.from(bytes);
        },
        async remove(path) {remote.delete(path); return !remote.has(path);},
      };
    },
  };
  return {site,route,provider,processes,manager,clock,failure,effects,claims,local,remote};
}

// Same marker and commit layout as the deploy-release archive fixture.
export const fixtureBuild = ["SPIDER_BUILD_ID=dd8901f@2026-01-01T00:00:00.000Z v1.2.3",
  "SPIDER_BUILD_COMMIT=dd8901f48264cd6ea30ba07ff1393cb1e6d8b444"] as const;
