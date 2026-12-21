import {closeSync,constants,fchmodSync,fsyncSync,openSync,realpathSync,writeFileSync} from 'node:fs';
import {dirname,isAbsolute,resolve} from 'node:path';
import {canonicalJson,type IO} from './deploy-wire';
import {isMachineId} from './machine-id';
import {parseDeployPolicy} from './deploy-ledger-policy';
import {MacSwitchHold} from './deploy-mac-switch';
import {observeDraft} from './deploy-policy-observe';

export async function runPolicyDraft(root:string,args:readonly string[],io:IO):Promise<number>{
  const [verb,machineFlag,machine,outFlag,file]=args;
  if(args.length!==5 || verb!=='draft' || machineFlag!=='--machine' || !isMachineId(machine) || outFlag!=='--out' ||
      !isAbsolute(file) || resolve(file)!==file || /[\x00-\x1f\x7f]/.test(file)){
    io.err('Use spider roam deploy-policy draft --machine <id> --out <absolute path>\n');return 2;
  }
  try{
    if(realpathSync(dirname(file))!==dirname(file))throw Error('draft-output');
    const section=await observeDraft(root,machine);
    const bytes=Buffer.from(canonicalJson({v:2,machines:{[machine]:section}}));
    parseDeployPolicy(bytes);
    const fd=openSync(file,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
    try {fchmodSync(fd,0o600);writeFileSync(fd,bytes);fsyncSync(fd);} finally {closeSync(fd);}
    io.out(`${canonicalJson(section)}\n`);return 0;
  }catch(error){
    const reason=error instanceof MacSwitchHold?error.message:error instanceof Error && /^(?:draft-[a-z-]+|snapshot-[a-z-]+|trial-launch-(?:unavailable|environment|owner|holder|reserved|stale|unspent|unauthenticated)|reserve-invalid)$/.test(error.message)?error.message:
      (error as NodeJS.ErrnoException)?.code==='EEXIST'?'draft-output-exists':'draft-unavailable';
    io.err(`${reason}\n`);return 1;
  }
}
