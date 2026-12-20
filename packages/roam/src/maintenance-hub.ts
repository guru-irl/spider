import { withAdmission } from "./maintenance";
import { admitDeploy, readAdmission, readServicePermit } from "./deploy-admission";
import { observeJobs, type Job } from "./maintenance-jobs";

export type ServiceEntryPorts = {observeJobs(root:string):Promise<Job[]>};
type Parked = {stop():Promise<void>;failed:Promise<never>};
function parked():Parked {
  const timer = setInterval(() => {}, 2 ** 30);
  return {failed:new Promise<never>(()=>{}),async stop() { clearInterval(timer); }};
}
async function allowed(root:string, family:"hub"|"supervisor", ports:ServiceEntryPorts):Promise<boolean> {
  const state = await readAdmission(root);
  if (state.state!=="valid") return false;
  if (state.mode==="normal") return true;
  // Automatic supervisor retries must be fenced before restricted startup is enabled.
  if (family==="supervisor" || state.mode!=="services" && state.mode!=="roster") return false;
  const jobs = (await ports.observeJobs(root)).filter(job=>job.active && job.pid===process.pid &&
    (family==="hub" ? job.mode==="hub" || job.mode==="hub-v0" : job.mode==="supervisor" || job.mode==="supervisor-v0"));
  if (jobs.length!==1) return false;
  const job = jobs[0], permit = readServicePermit(root,job.label);
  return admitDeploy(root,"service",job.label) && permit!==null && permit.run===state.run && permit.generation===state.generation &&
    permit.mode===job.mode && permit.definitionSha256===job.definitionSha256;
}

/** A denied launch remains parked until the service manager stops this process. */
export async function startServiceOrPark<T extends {stop():Promise<void>}>(root:string, family:"hub"|"supervisor", start:()=>Promise<T>, ports:ServiceEntryPorts={observeJobs}):Promise<T|Parked> {
  let starting = false;
  try {
    const result = await withAdmission(root,async()=>{
      let admitted:boolean;
      try { admitted=await allowed(root,family,ports); } catch { return null; }
      if (!admitted) return null;
      starting=true;
      return start();
    });
    return result.admitted && result.value!==null ? result.value : parked();
  } catch (error) {
    if (starting || (error as NodeJS.ErrnoException)?.code==="ENOENT") throw error;
    return parked();
  }
}
export function startMaintenanceHub(root:string, start:()=>Promise<{stop():Promise<void>}>, ports?:ServiceEntryPorts):Promise<{stop():Promise<void>}> {
  return startServiceOrPark(root,"hub",start,ports);
}
