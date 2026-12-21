import { piSessionId } from "./deploy-session-fixture";
import {createHash,randomBytes,randomUUID} from "node:crypto";
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import fs from "node:fs/promises";
import {syncBuiltinESMExports} from "node:module";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect,it,onTestFinished,vi} from "vitest";
import {deployFakes} from "./deploy-fakes";
import {bindLaunch,consumeLaunch,grantLaunch,readBoundLaunch,revokePermits,setAdmission,readAdmission,recloseAdmission} from "../deploy-admission";
import {phaseFence} from "../deploy-phase-fence";
import type {Request} from "../deploy-wire";

async function fixture(){
  const root=mkdtempSync(join(tmpdir(),"admission-")),run=randomUUID(),action="a".repeat(64),session=piSessionId();
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,"roam"),{mode:0o700});writeFileSync(join(root,"roam/config.json"),"{}",{mode:0o600});
  await setAdmission(root,run,"roster");
  const key=randomBytes(32);
  await grantLaunch(root,{run,action,session,generation:0},createHash("sha256").update(key).digest("hex"));
  const claim=await consumeLaunch(root,session,key);
  return {root,run,session,action,bind:()=>bindLaunch(root,session,`${action}.${claim!.token}`,{pid:123,birth:"saved"})};
}
it("failed bound publication leaves a revocable consumed record",async()=>{
  const f=await fixture(),rename=fs.rename;
  const spy=vi.spyOn(fs,"rename").mockImplementation(async(src,dst)=>{
    if(String(dst).endsWith(`/bound/${f.action}.json`))throw Error("interrupted");
    return rename(src,dst);
  });
  syncBuiltinESMExports();
  try {await expect(f.bind()).rejects.toThrow("interrupted");}
  finally {spy.mockRestore();syncBuiltinESMExports();}
  const file=join(f.root,"roam/deploy-admission/consumed",`${f.action}.json`);
  expect(JSON.parse(readFileSync(file,"utf8"))).toMatchObject({revoked:true,permit:{action:f.action}});
  expect(await f.bind()).toBeNull();
  await revokePermits(f.root,f.run);
  expect(await f.bind()).toBeNull();
});
it("allows final checks of a bound successor after normal admission without new launch rights",async()=>{
  const f=await fixture(),bound=await f.bind();expect(bound).not.toBeNull();
  await revokePermits(f.root,f.run);await setAdmission(f.root,f.run,"normal");
  expect(readBoundLaunch(f.root,f.action)).toBeNull();
  expect(readBoundLaunch(f.root,f.action,"final")).toEqual(bound);
  expect(await f.bind()).toBeNull();
});
it("admits empty restart evidence only at the roster fence",async()=>{
  const f=await fixture(),site={...deployFakes().site,root:f.root};
  const q={run:f.run,target:site.machine,step:"restart",verb:"restart"} as Request;
  expect(await phaseFence(site,q,0)).toBe(true);
  expect(await phaseFence(site,{...q,session:f.session},0)).toBe(false);
  await setAdmission(f.root,f.run,"normal");
  expect(await phaseFence(site,q,0)).toBe(false);
});

it("conversion containment closes only its own generation once and fences the previous launch claim",async()=>{
  const f=await fixture(),before=await readAdmission(f.root);
  expect(before).toEqual({state:'valid',mode:'roster',generation:0,run:f.run});
  await expect(recloseAdmission(f.root,randomUUID(),0)).rejects.toThrow('containment-conflict');
  await expect(recloseAdmission(f.root,f.run,1)).rejects.toThrow('containment-conflict');
  expect(await readAdmission(f.root)).toEqual(before);
  expect(await recloseAdmission(f.root,f.run,0)).toBe(1);
  expect(await readAdmission(f.root)).toEqual({state:'valid',mode:'closed',generation:1,run:f.run});
  expect(await recloseAdmission(f.root,f.run,0)).toBe(1);
  expect(await recloseAdmission(f.root,f.run,1)).toBe(1);
  expect(await f.bind()).toBeNull();
  await setAdmission(f.root,f.run,'services');
  await expect(recloseAdmission(f.root,f.run,0)).rejects.toThrow('containment-conflict');
  expect(await readAdmission(f.root)).toMatchObject({mode:'services',generation:1});
});
