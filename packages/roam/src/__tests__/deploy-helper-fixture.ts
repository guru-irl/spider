import type {SyncHelpers} from '../deploy-sync-helpers';
export function helperPins(ids:readonly string[],sha256:string,nodePath='/node'):SyncHelpers {
  return Object.fromEntries(ids.map((id,i)=>[id,{sha256,nativeFrom:'policy',platform:i?'linux':'darwin',arch:i?'x64':'arm64',nodePath}]));
}
