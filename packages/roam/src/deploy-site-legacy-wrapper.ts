export { isThinkingLevel } from "@spider/db-core/thinking";
import {processStartTime} from '../../subagents/src/process-identity';
import {bindLaunch,readAdmission,takeLaunchFile} from './deploy-admission';

export type LegacyBinding={root:string;run:string;generation:number;wrapper:string;bundle:string;sha256:string;node:string;
  helper:string;helperSha256:string;sessions:readonly {id:string;file:string;cwd:string}[]};
function check(value:unknown):asserts value {if(!value) throw Error('legacy-launch-denied');}
export async function bindLegacyFile(root:string,session:string,file:string,run:string,generation:number):Promise<void>{
  const admission=await readAdmission(root),birth=processStartTime(process.pid);
  check(birth && admission.state==='valid' && admission.mode==='roster' && admission.run===run && admission.generation===generation);
  const bound=await bindLaunch(root,session,takeLaunchFile(root,file,process.env),{pid:process.pid,birth});
  check(bound && bound.permit.run===run && bound.permit.generation===generation && bound.pid===process.pid && bound.birth===birth);
}
