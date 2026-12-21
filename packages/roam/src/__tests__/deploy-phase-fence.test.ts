import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { actionId, type Request, type Site } from "../deploy-wire";
import { readAdmission, setAdmission } from "../deploy-admission";
import { phaseFence } from "../deploy-phase-fence";
import { deployFakes } from "./deploy-fakes";

const run="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", other="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", sha="a".repeat(64);
test("checks the exact run, generation and phase against live admission",async()=>{
  const root=mkdtempSync(join(tmpdir(),"phase-fence-")); onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,"roam"),{mode:0o700}); writeFileSync(join(root,"roam/config.json"),"{}",{mode:0o600});
  const site:Site={...deployFakes().site,root,runDir:join(root,"roam/deploy/runs"),agentDir:join(root,"agent")};
  const q=(step:Extract<Request["step"],Request["verb"]>):Request=>({version:1,run,target:site.machine,parent:run,action:actionId(run,site.machine,step,sha,1),ordinal:1,revision:1,intentAt:1,
    step,verb:step,role:"act",nonce:other,specSha256:sha,workerSha256:sha,inputsSha256:null,input:{name:"spec.json",sha256:sha,bytes:1}});
  await setAdmission(root,run,"closed"); const admission=await readAdmission(root); if(admission.state!=="valid") throw Error("admission-invalid");
  expect(await phaseFence(site,q("install"),admission.generation)).toBe(true);
  expect(await phaseFence(site,q("verify"),admission.generation)).toBe(true);
  expect(await phaseFence(site,q("health"),admission.generation)).toBe(false);
  expect(await phaseFence(site,{...q("install"),run:other},admission.generation)).toBe(false);
  expect(await phaseFence(site,q("install"),admission.generation+1)).toBe(false);
  await setAdmission(root,run,"services");
  expect(await phaseFence(site,q("install"),admission.generation)).toBe(false);
  expect(await phaseFence(site,q("health"),admission.generation)).toBe(true);
  await setAdmission(root,run,"roster");
  expect(await phaseFence(site,q("health"),admission.generation)).toBe(false);
  expect(await phaseFence(site,q("adoption"),admission.generation)).toBe(true);
});
