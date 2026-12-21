import type { DeployRoute } from "./deploy-route-types";
import type { SettleContext } from "./deploy-context-types";
import type { Peer } from "./contracts";

export type ComposedSite = {ctx:SettleContext; route:DeployRoute|null; core:string; peer:Peer|null};
