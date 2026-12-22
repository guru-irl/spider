import { piSessionId } from "./deploy-session-fixture";
import { expect, it } from "vitest";
import { deployFakes } from "./deploy-fakes";
import { drainRoster, type DrainPorts } from "../deploy-drain";
import type { Session, Roster } from "../deploy-wire";

function fixture() {
  const f = deployFakes(), signals: [number,string][] = [];
  const session = (pid:number): Session => ({
    home:{sessionId:piSessionId(pid), machine:f.site.machine, role:"ordinary", epoch:2,
      owner:{pid,birth:`birth-${pid}`},build:"old"},kind:"managed",launcher:pid===41?"herdr-pane":"herdr-shell-child",
    uid:100,createdAt:1,boot:f.clock.boot,core:"core",terminal:`term-${pid}`,cwd:"/project",file:`/log/${pid}`,
    provider:"provider",model:"model",thinking:"low",
  });
  const ref = {name:"external.json",bytes:1,sha256:"a".repeat(64)};
  const roster:Roster = {sessions:[session(41),session(42)],jobs:[],external:ref,writers:ref,
    busy:[{session:session(42).home.sessionId,kind:"write",ageMs:500}]};
  for (const pid of [41,42,43]) f.processes.set(pid,{birth:`birth-${pid}`,running:true});
  const ports:DrainPorts = {
    now:f.clock.now, wait:async ms=>f.clock.advance(ms),
    tree:async pid=>({groups:[],descendants:pid===41?[{pid:42,startIdentity:"birth-42",command:"pi"}]:[]}),
    async permit() {}, async released() { return true; },
    async probe(pid) {
      const row = f.processes.get(pid)!;
      return row.running ? {kind:"live",startIdentity:row.birth,pi:pid!==43} : {kind:"absent"};
    },
    async signal(pid,signal) { signals.push([pid,signal]); f.processes.get(pid)!.running=false; },
    async intent(row,work) { f.effects.push(row.home.sessionId); await work(); },
  };
  return {...f,ports,roster,signals,run:()=>drainRoster(f.site,roster,ports)};
}

it("stops saved leaves first, never the shell, and does not change homes", async()=>{
  const f = fixture(), prior = structuredClone(f.roster);
  await f.run();
  expect(f.signals).toEqual([[42,"SIGTERM"],[41,"SIGTERM"]]);
  expect(f.effects).toEqual(prior.sessions.map(s=>s.home.sessionId).reverse());
  expect(f.processes.get(43)?.running).toBe(true);
  expect(f.roster).toEqual(prior);
});

it("checks PID birth again after writing the intent", async()=>{
  const f = fixture();
  f.ports.intent = async (_,work)=>{ f.processes.get(42)!.birth="reused"; await work(); };
  await expect(f.run()).rejects.toThrow();
  expect(f.signals).toEqual([]);
});

it.each(["reparented","selection","generation","turn"])("refuses %s drift at the last permit",async reason=>{
  const f = fixture();
  f.ports.permit = async ()=>{ if (f.effects.length) throw Error(reason); };
  await expect(f.run()).rejects.toThrow(reason);
  expect(f.signals).toEqual([]);
});

it("a missing permit cannot create a stop intent",async()=>{
  const f = fixture();
  f.ports.permit = async ()=>{throw Error("busy");};
  await expect(f.run()).rejects.toThrow("busy");
  expect([f.effects,f.signals]).toEqual([[],[]]);
});

it.each(["live","lock"])("holds on a surviving %s without escalation",async kind=>{
  const f = fixture();
  if (kind==="live") f.ports.signal=async (pid,sig)=>{f.signals.push([pid,sig]);};
  else f.ports.released=async()=>false;
  await expect(f.run()).rejects.toThrow();
  expect(f.signals).toEqual([[42,"SIGTERM"]]);
});
