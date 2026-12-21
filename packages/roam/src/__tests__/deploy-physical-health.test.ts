import {test,expect} from 'vitest';
import type {RoamStatus} from '../diagnostics';
import {checkPublishedHealth} from '../deploy-physical-health';

function valid(){
  const peers=Array.from({length:7},(_,i)=>({machineId:`box${i}`,alias:`box${i}`,connected:true,lastSyncAt:5000,observationAgeMs:2000,backlog:0,failure:null}));
  const status:RoamStatus={enabled:true,cached:true,available:true,complete:true,homes:[],homeConflicts:[],sessions:[],conversationFeeds:[],stores:[],peers,
    warnings:[],suspensions:[],incompleteOperations:[],sourceCleanups:[],diagnostics:[]};
  const doctor={enabled:true,diagnostics:[]};
  return {doctor,status,expected:peers.map(row=>row.machineId)};
}
test('published health accepts exactly the current connected cohort and a quiet local journal',()=>{
  const {doctor,status,expected}=valid();
  expect(()=>checkPublishedHealth(doctor,status,expected,7000,5000)).not.toThrow();
  expect(()=>checkPublishedHealth(doctor,{...status,peers:[]},[],7000,5000)).not.toThrow();
});
test.each(['stale','backlog','different peer','disconnected','pending','not complete','local hold','clock skew'] as const)('published health refuses %s',problem=>{
  const {doctor,status,expected}=valid();
  if(problem==='stale')status.peers[0].observationAgeMs=120001;
  if(problem==='backlog')status.peers[0].backlog=1;
  if(problem==='different peer')status.peers[0].machineId='other';
  if(problem==='disconnected')status.peers[0].connected=false;
  if(problem==='pending')status.incompleteOperations=null;
  if(problem==='not complete')status.complete=false;
  if(problem==='local hold')status.homeConflicts.push('session');
  if(problem==='clock skew')status.peers[0].lastSyncAt=7001;
  expect(()=>checkPublishedHealth(doctor,status,expected,7000,5000)).toThrow('ledger-health-unverified');
});

test.each(['previous round','incomplete refresh','unreachable peer'] as const)('published health rejects cached success from %s',problem=>{
  const {doctor,status,expected}=valid();
  if(problem==='previous round'){
    status.peers[0].lastSyncAt=4999;
    status.peers[0].observationAgeMs=2001; // Fresh observation, but before the health step.
  }
  if(problem==='incomplete refresh')status.peers[0].observationAgeMs=1000;
  if(problem==='unreachable peer')status.warnings.push({machineId:expected[0],kind:'unreachable'});
  expect(()=>checkPublishedHealth(doctor,status,expected,7000,5000)).toThrow('ledger-health-unverified');
});
