import { createHash } from "node:crypto";
import type { ProbeFileRoute } from "../preflight-transfer";
import { artifactPath, canonicalJson, encodeRequest, parseRequest, encodeReceipt, jobExit, type Artifact, type Provider, type Request, type Site, type WireReceipt } from "../deploy-wire";

export type DeployFakes = {
  site:Site; provider:Provider;
  route:{
    start(q:Request):Promise<{exit:number;stdout:Buffer}>;
    inspect(q:Request):Promise<{exit:number;stdout:Buffer}>;
    transfer(direction:"put"|"get",run:string,action:string,slot:string,ref:Artifact,file:string,limit:number):Promise<void>;
    probe():Promise<ProbeFileRoute>;
  };
  processes:Map<number,{birth:string;running:boolean}>;
  manager:{active:boolean;inhibited:boolean};
  clock:{now():number;advance(ms:number):void;boot:string};
  failure:{drop:boolean;outcome:WireReceipt["outcome"];offline:boolean};
  effects:string[]; claims:Map<string,Artifact>; local:Map<string,Buffer>; remote:Map<string,Buffer>;
};

export function deployFakes():DeployFakes {
  const site:Site = {root:"/synthetic",agentDir:"/synthetic/agent",machine:"00000000-0000-4000-8000-000000000002",role:"box",runDir:"/synthetic/runs"};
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
  const nonces = new Set<string>();
  async function send(input:Request,role:Request["role"]) {
    const q = parseRequest(encodeRequest(input));
    if (failure.offline || q.role !== role || site.machine !== q.target) throw Error("unavailable");
    if (role === "observe" && nonces.has(q.nonce)) throw Error("nonce-reuse");
    nonces.add(q.nonce);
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
    if (failure.drop) throw Error("missing-reply");
    return {exit:jobExit[outcome],stdout:encodeReceipt({version:1,run:q.run,action:q.action,role,nonce:q.nonce,machine:site.machine,boot:clock.boot,
      workerSha256:q.workerSha256,outcome,artifacts,...(effectSha256 ? {effectSha256} : {})})};
  }
  const local = new Map<string,Buffer>(), remote = new Map<string,Buffer>();
  const route = {
    start:(q:Request) => send(q,"act"), inspect:(q:Request) => send(q,"observe"),
    async transfer(direction:"put"|"get",run:string,action:string,slot:string,ref:Artifact,file:string,limit:number) {
      const key = artifactPath(site,run,action,slot,ref.name);
      const bytes = direction === "put" ? local.get(file) : remote.get(key);
      if (!bytes || bytes.length !== ref.bytes || bytes.length > limit || createHash("sha256").update(bytes).digest("hex") !== ref.sha256) throw Error("transfer-mismatch");
      if (direction === "put") remote.set(key,Buffer.from(bytes)); else local.set(file,Buffer.from(bytes));
    },
    async probe():Promise<ProbeFileRoute> {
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
