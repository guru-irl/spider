import {physicalJoin,checkHubIdentity} from './deploy-production';
import type {LaunchInventory} from './deploy-launch-system';
import {checkTriggerSupport} from './deploy-site-triggers';
import {checkMacSwitch} from './deploy-mac-switch';
import {dirname} from 'node:path';
import {checkLaunchCoverage} from './deploy-terminal-record';
import { deployEnrolled, readAdmission } from "./deploy-admission";
import {trialSuccessors} from './deploy-ledger-trial';
import {successorRestarters} from './deploy-restarter-policy';
import { applyTrial, retainedRunCut, approvedScopeInput, cacheDeployInputs, requireMigrationWindow, withMigrationApproval, type MigrationApproval } from "./deploy-approve";
import { observedScope } from "./deploy-compose";
import { describeCutScope, matchesApproval } from "./deploy-cut-approval";
import { scopePolicy } from "./deploy-hub-enrollment";
import { installHubJoin, type HubStartup } from "./deploy-hub-install";
import { bindOwner, checkLaunch, launchDeploy, ownDeploy, ownerOperation } from "./deploy-owner";
import { checkLoaderCapabilities, loaderProofFor } from "./deploy-loader-capability";
import { readApprovedPackage, readRelease } from "./deploy-release";
import { canonicalJson } from "./deploy-wire";

/** No route resolution or one-use marker until local evidence and providers agree. */
async function checkLocal(root:string,file:string,migration:MigrationApproval) {
  requireMigrationWindow(migration);
  const {release,approval,manifest,template}=await readApprovedPackage(file,root);
  await withMigrationApproval(root,approval,async binding=>{
    if (binding.used || binding.mode!==migration.mode || binding.scope!==migration.scopeSha256 ||
        binding.context!==migration.contextSha256 || binding.environment!==migration.environment ||
        canonicalJson(binding.window)!==canonicalJson(migration.window) || binding.release!==release.releaseSha256)
      throw Error("trial-scope-invalid");
    const input=approvedScopeInput(root,migration);
    const {scope,context}=describeCutScope(input,migration.window);
    if (scope.cohort.length!==8 || !matchesApproval(approval,scope,context) || scope.release!==release.releaseSha256 || context.successor!==null)
      throw Error("trial-scope-invalid");
    const policy=scopePolicy(root,approval.hub,scope);
    checkLoaderCapabilities(scope.cohort.map(m=>m.id),policy,migration.mode,loaderProofFor,approval,manifest,template);
    checkLaunchCoverage(policy,approval.hub,context);
    for(const section of Object.values(policy.machines))checkTriggerSupport(section.restarters,section.platform);
    const hub=policy.machines[approval.hub];
    if(hub.legacy)checkMacSwitch({root,agentDir:dirname(dirname(hub.shim!.path))},hub.macSwitch);
    const admission=await readAdmission(root);
    if (!deployEnrolled(root) || admission.state!=="valid" || admission.mode!=="normal") throw Error("trial-admission-unavailable");
    checkHubIdentity(root,approval.hub);
  });
  return release;
}

const owner:HubStartup["owner"]=root=>({
  checkLocal:(file,migration)=>checkLocal(root,file,migration),
  readRelease,enrollment:observedScope,
  async cacheInputs(file,path,approval,reader,operation){
    if(operation==='migration'){
      const trial=await applyTrial(path,approval),policy=scopePolicy(path,approval.hub,trial.scope);
      for(const [machine,section] of Object.entries(policy.machines)){
        const rows=trialSuccessors(path,trial.receipt,machine,trial.cut.policy);
        successorRestarters(section.restarters,rows);
      }
    }
    const archive=await cacheDeployInputs(file,path,approval,reader,operation);
    if(operation==='migration' || operation==='trial'){
      const hub=scopePolicy(path,approval.hub,retainedRunCut(path,approval).scope).machines[approval.hub];
      if(hub.legacy)checkMacSwitch({root:path,agentDir:dirname(dirname(hub.shim!.path))},hub.macSwitch);
    }
    return archive;
  },
  checkLaunch,launchDeploy,bindOwner,ownerOperation,ownDeploy,
});

let registered:LaunchInventory|undefined;
export function registerDeploy(inventory:LaunchInventory):void {
  if(registered===inventory)return;
  installHubJoin({owner,join:physicalJoin(inventory)});
  registered=inventory;
}
