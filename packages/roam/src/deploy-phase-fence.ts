import { readAdmission } from "./deploy-admission";
import type { Request, Site } from "./deploy-wire";

/** A read-only check; callers repeat it around their independent observations. */
export async function phaseFence(site:Site,q:Request,generation:number):Promise<boolean> {
  if (site.machine !== q.target || !Number.isSafeInteger(generation) || generation < 0) return false;
  const modes:Partial<Record<Request["step"],readonly string[]>> = {
    install:["closed"],verify:["closed"],health:["services"],adoption:["roster"],restart:q.session===undefined?["roster"]:[],
  };
  const allowed = modes[q.step];
  if (!allowed || q.verb !== q.step) return false;
  const state = await readAdmission(site.root);
  return state.state === "valid" && state.run === q.run && state.generation === generation && allowed.includes(state.mode);
}
