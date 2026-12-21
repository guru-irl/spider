import {checkLaunchCoverage} from './deploy-terminal-record';
import { deployEnrolled, readAdmission } from "./deploy-admission";
import { approvedScopeInput, cacheDeployInputs, requireMigrationWindow, withMigrationApproval, type MigrationApproval } from "./deploy-approve";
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
    const admission=await readAdmission(root);
    if (!deployEnrolled(root) || admission.state!=="valid" || admission.mode!=="normal") throw Error("trial-admission-unavailable");
  });
  return release;
}

const owner:HubStartup["owner"]=root=>({
  checkLocal:(file,migration)=>checkLocal(root,file,migration),
  readRelease,cacheInputs:cacheDeployInputs,enrollment:observedScope,
  checkLaunch,launchDeploy,bindOwner,ownerOperation,ownDeploy,
});

installHubJoin({owner});
