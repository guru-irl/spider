import { piSessionId } from "./deploy-session-fixture";
import {test,expect} from 'vitest';
import type {RetainedSite} from '../deploy-site-record';
import {readinessHomes} from '../deploy-ready-homes';
import type {StrictSnapshot} from '../deploy-ledger-writers';

const machine='local',owner={pid:11,birth:'one'},first={sessionId:piSessionId(1),machine,role:'ordinary' as const,epoch:1,build:'old',owner};
const second={...first,sessionId:piSessionId(2),owner:{pid:12,birth:'two'}};
function fixture(){
  const stop={intent:{step:'stop',session:first.sessionId},result:{kind:'success'}};
  const state={targets:[{target:machine,history:[stop]}]};
  const sessions=[first,second].map(home=>({home,boot:'boot'}));
  const record={site:{machine},sessions,state} as unknown as RetainedSite;
  const sample={boot:'boot',coverage:'a'.repeat(64),unknown:0,absent:[owner],rows:[{home:second,process:{kind:'live',...second.owner}}]} as unknown as StrictSnapshot;
  return {record,sample,stop};
}
test('a partial stop keeps the absent home in the next scheduling census',()=>{
  const {record,sample}=fixture();
  expect(readinessHomes(record,sample)).toEqual([{...first,owner:null},second]);
});
test.each(['missing absence','foreign birth','other boot','failed stop','still live','unknown process'] as const)('never infer a stopped home from %s',problem=>{
  const {record,sample,stop}=fixture();
  if(problem==='missing absence')sample.absent=[];
  if(problem==='foreign birth')sample.absent=[{...owner,birth:'other'}];
  if(problem==='other boot')sample.boot='different';
  if(problem==='failed stop')stop.result.kind='failed';
  if(problem==='still live')sample.rows=[...sample.rows,{home:first,process:{kind:'live',...owner}} as StrictSnapshot['rows'][number]];
  if(problem==='unknown process')sample.unknown=1;
  expect(()=>readinessHomes(record,sample)).toThrow('readiness-owner');
});
