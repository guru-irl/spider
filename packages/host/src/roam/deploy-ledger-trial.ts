import { trialBindings, type Cut, type Inputs, type TrialBindings, type TrialPorts } from "@spider/roam/deploy-ledger-trial-bindings";
import type { Site } from "@spider/roam/deploy-wire";

type Bind = (site: Site, cut: Cut, inputs: Inputs) => TrialBindings;
type Builtins = (site: Site, cut: Cut, inputs: Inputs) => TrialPorts;

/** Construct at the trusted host entry, never from command arguments or the job document. */
export function trialHost(environment: Cut["environment"], builtins?: Builtins): { operator: Bind; job: Bind } {
  const bind: Bind = (site, cut, inputs) => {
    if (cut.id !== "ledger-v15" || cut.mode !== "trial") throw Error("trial-only");
    if (environment !== cut.environment) throw Error("trial-environment-mismatch");
    return trialBindings(site, cut, inputs, builtins?.(site, cut, inputs));
  };
  return { operator: bind, job: bind };
}
