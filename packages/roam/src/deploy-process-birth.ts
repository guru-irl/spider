import {readFileSync} from 'node:fs';
import type {ManagerCommandPorts} from './maintenance-jobs';

/** Use the same clock as the installed resume-offer, including kernel start ticks. */
export function coreStart(birth:string,linux?:{boot:number;hz:number}):number {
  const start=birth.startsWith('posix:')?Date.parse(birth.slice(6)+' UTC'):
    linux && Number.isSafeInteger(linux.boot) && linux.boot>0 && Number.isSafeInteger(linux.hz) && linux.hz>0 && /^linux:[0-9]+$/.test(birth)?
      linux.boot*1000+Number(birth.slice(6))*1000/linux.hz:NaN;
  if(!Number.isFinite(start) || start<=0)throw Error('core-epoch-unavailable');
  return start;
}
export async function processBirthTime(birth:string,manager:()=>ManagerCommandPorts):Promise<number>{
  if(birth.startsWith('posix:'))return coreStart(birth);
  const result=await manager().run(['/usr/bin/getconf','CLK_TCK']);
  if(result.code || result.stderr.length)throw Error('core-epoch-unavailable');
  return coreStart(birth,{boot:Number(/^btime (\d+)$/m.exec(readFileSync('/proc/stat','utf8'))?.[1]),hz:Number(result.stdout.toString().trim())});
}
