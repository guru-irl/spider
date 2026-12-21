import {lstatSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {HELPER_EXCHANGE_FEATURE} from '@spider/intercom/protocol';
import {privateBroker,samePrivateBroker} from '../../intercom/src/broker/roam-v0-client';
import {observeBrokerFeatures} from './intercom-helper';
import {ledgerPlatform,type Listener} from './deploy-ledger-descriptors';
import {legacyBrokerHash} from './deploy-mac';
import {processBirthTime} from './deploy-process-birth';
import {processArguments} from './deploy-trial-children';
import {createDeployManagerPorts} from './maintenance-jobs';
import {observedFile} from './deploy-site-producers';
import {sha} from './deploy-site-physical';
import {brokerHold,type Site} from './deploy-wire';

export type LegacyBroker={packageDir:string;treeSha256:string;after:number};
export type BrokerProof={legacyBroker:LegacyBroker;brokerSha256?:never}|{brokerSha256:string;legacyBroker?:never};
type Owner={pid:number;birth:string;uid:number;boot:string};
type Reads={sockets?(path:string):Promise<Listener[]>;argv(pid:number):Promise<string[]>;
  probe(pid:number):Promise<{birth:string;uid:number;boot:string;path?:string}|null>};

/** The broker predates deploy markers. Bracket the helper's health exchange
 * with independent reads of the listener, process generation and script. */
export async function verifyLegacyBroker(site:Site,pin:LegacyBroker,owner:Owner,
    io:Reads={...ledgerPlatform(process.platform),argv:processArguments}):Promise<void>{
  const {pid,birth,uid,boot}=owner,script=join(pin.packageDir,'dist/intercom/broker.mjs');
  if(!Number.isSafeInteger(pid) || pid<2 || !birth || !boot || uid!==process.getuid?.())throw Error('v14-broker-owner');
  let started:number;
  try{started=await processBirthTime(birth,()=>createDeployManagerPorts(site));}catch{throw Error('v14-broker-birth');}
  if(!Number.isFinite(pin.after) || pin.after<=0 || started<=pin.after || started>Date.now())throw Error('v14-broker-birth');
  function socket(){
    try{const value=privateBroker(site.agentDir);if(value)return value;}catch{/* Refuse an unobservable socket. */}
    throw Error('v14-broker-socket');
  }
  const endpoint=socket();
  async function sample(){
    const listeners=await io.sockets?.(endpoint.path);
    if(!listeners || listeners.length!==1)throw Error(listeners?.length?'v14-broker-duplicate':'v14-broker-socket');
    if(listeners[0].pid!==pid || listeners[0].path!==endpoint.path || !samePrivateBroker(endpoint,socket()))throw Error('v14-broker-owner');
    const live=await io.probe(pid),argv=await io.argv(pid);
    if(!live || live.uid!==uid || live.boot!==boot || live.birth!==birth || !live.path || argv[0]!==live.path)throw Error('v14-broker-owner');
    if(argv.length!==2 || argv[1]!==script || !lstatSync(join(pin.packageDir,'dist')).isDirectory() ||
      !lstatSync(join(pin.packageDir,'dist/intercom')).isDirectory() || !lstatSync(script).isFile() || realpathSync(script)!==script)throw Error('v14-broker-outside-tree');
    return sha(observedFile(script,256*1024*1024));
  }
  try{
    const before=await sample();
    let expected:string;
    try{expected=legacyBrokerHash(site.role,pin.packageDir,pin.treeSha256);}catch{throw Error('v14-broker-hash');}
    if(before!==expected)throw Error('v14-broker-hash');
    const features=await observeBrokerFeatures(site.agentDir).catch(error=>{
      throw Error(error instanceof Error && error.message==='broker-unavailable'?'v14-broker-silent':'v14-broker-protocol');
    });
    if(!features.includes(HELPER_EXCHANGE_FEATURE))throw Error('v14-broker-protocol');
    if(await sample()!==expected)throw Error('v14-broker-hash');
  }catch(error){
    if(error instanceof Error && brokerHold(error.message))throw error;
    throw Error('v14-broker-unverified');
  }
}
