import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import * as processIdentity from "../../../subagents/src/process-identity";
import { scratchDbPath } from "@spider/db-core/testutil";
import { dirname } from "node:path";
import { grantService, setAdmission } from "../deploy-admission";
import { readPauseGeneration } from "../maintenance";
import { startMaintenanceHub, startServiceOrPark } from "../maintenance-hub";
import type { Job } from "../maintenance-jobs";

const run="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", sha="a".repeat(64), label="com.spider.roam.hub-v0";
function fixture() {
  const root=mkdtempSync(join(dirname(scratchDbPath("deploy-entry")),"deploy-entry-"));
  mkdirSync(join(root,"roam"),{mode:0o700});
  writeFileSync(join(root,"roam","config.json"),"{}",{mode:0o600});
  onTestFinished(()=>{vi.restoreAllMocks();rmSync(root,{recursive:true,force:true});});
  vi.spyOn(processIdentity,"processStartTime").mockReturnValue("synthetic");
  vi.spyOn(process,"kill").mockImplementation(()=>true);
  return root;
}
const job:Job={mode:"hub-v0",label,definitionSha256:sha,node:"/node",path:"/bin",active:true,pid:process.pid,birth:"synthetic"};

it("parks a service without its permit after the pause marker is gone",async()=>{
  const root=fixture(); await setAdmission(root,run,"closed"); await setAdmission(root,run,"services");
  let starts=0;
  const service=await startMaintenanceHub(root,async()=>{starts++;return {async stop(){}};},{observeJobs:async()=>[job]});
  onTestFinished(()=>service.stop());
  expect(starts).toBe(0);
});

it("starts normally without consulting the manager outside a deployment",async()=>{
  const root=fixture(); let starts=0, reads=0;
  const service=await startMaintenanceHub(root,async()=>{starts++;return {async stop(){}};},{observeJobs:async()=>{reads++;return [];}});
  onTestFinished(()=>service.stop()); expect([starts,reads]).toEqual([1,0]);
});

it("parks a permitted hub when its generation changes",async()=>{
  const root=fixture(); await setAdmission(root,run,"closed"); await setAdmission(root,run,"services");
  const generation=readPauseGeneration(root)!;
  await grantService(root,{run,generation,mode:"hub-v0",label,definitionSha256:sha});
  const file=join(root,"roam","maintenance-generation.json"), next=`${file}.next`;
  writeFileSync(next,JSON.stringify({version:1,generation:generation+1}),{mode:0o600,flag:"wx"}); renameSync(next,file);
  let starts=0;
  const service=await startMaintenanceHub(root,async()=>{starts++;return {async stop(){}};},{observeJobs:async()=>[job]});
  onTestFinished(()=>service.stop()); expect(starts).toBe(0);
});

it("parks when the restricted manager observation is unavailable",async()=>{
  const root=fixture(); await setAdmission(root,run,"closed"); await setAdmission(root,run,"services");
  let starts=0;
  let service:{stop():Promise<void>}|undefined, outcome="error";
  try { service=await startMaintenanceHub(root,async()=>{starts++;return {async stop(){}};},{observeJobs:async()=>{throw Object.assign(Error("unavailable"),{code:"ENOENT"});}}); outcome="parked"; } catch { /* A denied entry must not exit. */ }
  onTestFinished(async()=>{await service?.stop();});
  expect(outcome).toBe("parked"); expect(starts).toBe(0);
});

it.each(["matching","wrong-pid","wrong-digest","missing-permit"] as const)("admits only a %s manager-owned supervisor",async condition=>{
  const root=fixture(); await setAdmission(root,run,"closed"); await setAdmission(root,run,"services");
  const supervisor:Job={...job,mode:"supervisor-v0",label:"spider-roam-supervisor-v0.service"};
  if(condition!=="missing-permit") await grantService(root,{run,generation:readPauseGeneration(root)!,mode:supervisor.mode,label:supervisor.label,definitionSha256:condition==="wrong-digest"?"b".repeat(64):sha});
  let starts=0;
  const observed=condition==="wrong-pid"?{...supervisor,pid:process.pid+1}:supervisor;
  const service=await startServiceOrPark(root,"supervisor",async()=>{starts++;return {async stop(){}};},{observeJobs:async()=>[observed]});
  onTestFinished(()=>service.stop()); expect(starts).toBe(condition==="matching"?1:0);
});

it("identifies a permitted legacy hub from its manager-owned process",async()=>{
  const root=fixture(); await setAdmission(root,run,"closed"); await setAdmission(root,run,"services");
  const legacy:Job={...job,mode:"hub",label:"com.spider.roam.hub"};
  await grantService(root,{run,generation:readPauseGeneration(root)!,mode:legacy.mode,label:legacy.label,definitionSha256:sha});
  let starts=0;
  const service=await startMaintenanceHub(root,async()=>{starts++;return {async stop(){}};},{observeJobs:async()=>[legacy]});
  onTestFinished(()=>service.stop()); expect(starts).toBe(1);
});

it.each(["matching","wrong-pid","wrong-mode","wrong-digest","duplicate"] as const)("admits only a %s manager-owned hub",async condition=>{
  const root=fixture(); await setAdmission(root,run,"closed"); await setAdmission(root,run,"services");
  await grantService(root,{run,generation:readPauseGeneration(root)!,mode:condition==="wrong-mode"?"hub":"hub-v0",label,definitionSha256:condition==="wrong-digest"?"b".repeat(64):sha});
  let starts=0;
  const actual=condition==="wrong-pid"?{...job,pid:process.pid+1}:job;
  const service=await startMaintenanceHub(root,async()=>{starts++;return {async stop(){}};},{observeJobs:async()=>condition==="duplicate"?[actual,actual]:[actual]});
  onTestFinished(()=>service.stop());
  expect(starts).toBe(condition==="matching"?1:0);
});
