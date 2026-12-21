import {pinTrustedParents} from './deploy-v14-native-closure';
import {realpathSync} from 'node:fs';
import {join} from 'node:path';
import {verifiedHelperEntries,type SyncHelpers} from './deploy-sync-helpers';
import {installedBytes,sha} from './deploy-site-physical';
import {checkNativePolicy,type NativePolicy} from './deploy-native-policy';

export type InstalledBuild={machine:string;core:string;tree:string;handler:string;
  node:{sha256:string;version:string;abi:string;platform:string;arch:string}};
export type SyncGrant={file:string;sha256:string;options:{machine:string;nodePath:string;nodeSha256:string;
  native:NativePolicy;installedBuilds:readonly InstalledBuild[]}};
type Provision={stage:string;machine:string;cohort:readonly string[];helpers:SyncHelpers;manifest:Buffer;
  manifestSha256:string;helperManifestSha256:string;packageDir:string;nodeSha256:string;native:NativePolicy;installedBuilds:readonly InstalledBuild[]};

export function checkSyncNode(nodePath:string,expected:string):void {
  if(nodePath!==realpathSync(process.execPath))throw Error('sync-helper-node');
  const recheck=pinTrustedParents(nodePath,'sync-helper-node');
  if(sha(installedBytes(nodePath,512*1024*1024))!==expected)throw Error('sync-helper-node');
  recheck();
}

/** Only a fresh sync process may import the neutral module. The staged release
 * supplies JavaScript; the authenticated installed package supplies native files. */
export function provisionSyncHelper(input:Provision):SyncGrant{
  const {stage,machine,cohort,helpers,manifest,manifestSha256,helperManifestSha256,packageDir,nodeSha256,native,installedBuilds}=input;
  const pin=verifiedHelperEntries(helpers,cohort,manifest,manifestSha256,helperManifestSha256,file=>installedBytes(join(stage,file)))[machine];
  if(!pin || pin.platform!==process.platform || pin.arch!==process.arch)throw Error('sync-helper-node');
  checkSyncNode(pin.nodePath,nodeSha256);
  if(!Array.isArray(installedBuilds) || installedBuilds.length!==cohort.length || cohort.some(id=>{
    const rows=installedBuilds.filter(row=>row.machine===id),node=rows[0]?.node;
    return rows.length!==1 || !node || node.platform!==helpers[id].platform || node.arch!==helpers[id].arch ||
      id===machine && (node.sha256!==nodeSha256 || node.version!==process.versions.node || node.abi!==process.versions.modules);
  }))throw Error('sync-helper-fleet');
  checkNativePolicy(native,packageDir,pin.platform,pin.arch,machine);
  return {file:join(stage,pin.file),sha256:pin.sha256,options:{machine,nodePath:pin.nodePath,nodeSha256,
    native:structuredClone(native),installedBuilds:structuredClone(installedBuilds)}};
}
