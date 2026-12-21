import { trialFenceProviders, applyFenceProviders } from "./deploy-ledger-site-evidence";
import { hasRestarterChannels, type DeployPolicy } from "./deploy-ledger-policy";
import { verifyInertTemplate } from "./deploy-legacy-shim";
import { isMachineId } from "./machine-id";
import type { Approval } from "./deploy-release";

// Both the hub check and the staged worker resolve the same pause/stop factories.
const providers:Readonly<{trial:typeof trialFenceProviders;apply:typeof applyFenceProviders}> = Object.freeze({trial:trialFenceProviders, apply:applyFenceProviders});
export function loaderProofFor(machine:string):typeof providers|undefined {
  return isMachineId(machine) ? providers : undefined;
}

/** Capability only. No admission change, inhibition readback or stop receipt exists yet. */
export function checkLoaderCapabilities(members:readonly string[],policy:DeployPolicy,mode:"trial"|"apply",
  lookup:typeof loaderProofFor,approval:Approval,manifest:Buffer,template:Buffer|undefined):string {
  for (const machine of members) {
    const section=policy.machines[machine];
    if (!section?.shim) throw Error("trial-shim-missing");
    if (!hasRestarterChannels(section.restarters)) throw Error("trial-restarters-missing");
    if (typeof lookup(machine)?.[mode]!=="function") throw Error("trial-loader-provider-missing");
  }
  return verifyInertTemplate(approval.attempt,manifest,approval.manifestSha256,template);
}
