import { isDeepStrictEqual as same } from 'node:util';
import type { ProcessSnapshot } from './deploy-processes';
import type { CensusResult } from './deploy-roster';
import type { Home } from './fleet-record';
import { isArtifact } from './deploy-wire';
import type { Session, Site } from './deploy-wire';
import { requireApplyUnlatched, requireMigrationMode, type MigrationState } from './fleet-migration';

export function requireRecoveryCensus(census:CensusResult,homes:readonly Home[],target:string,unchanged:readonly string[],replaying=false,legacyTree?:import('./deploy-site-physical').VerifiedLegacyTree):void {
  const fail=(id:string)=>{throw Error(`recovery-writer-unverified:${id}`);};
  if (!census || census.strictness!=='migration' || !isArtifact(census.writers) ||
      !Array.isArray(census.homes) || !Array.isArray(census.turns) || !Array.isArray(census.busy) ||
      census.homes.length!==homes.length || census.turns.length!==homes.length || new Set(homes.map(h=>h.sessionId)).size!==homes.length ||
      new Set(unchanged).size!==unchanged.length || unchanged.some(id=>!homes.some(h=>h.sessionId===id && h.owner!==null)))
    fail(target);
  // A verified old launch proves identity, never idleness. Account for
  // each absent renewal explicitly; no other unknown can be discounted.
  const missing=census.turns.filter(t=>t.state==='unproven');
  if(census.valid!==(missing.length===0) || census.unknown!==missing.length)fail(target);
  for(const home of homes){
    const found=census.homes.filter(h=>h.sessionId===home.sessionId),turn=census.turns.filter(t=>t.session===home.sessionId);
    if(found.length!==1 || !same(found[0],home) || turn.length!==1)fail(home.sessionId);
    const reading=turn[0];
    if(reading.state==='unproven'){
      if(!legacyTree || home.build!==legacyTree.build || !home.owner || !same(reading.owner,home.owner) ||
          reading.reason!=='v14-no-turn-renewal' || reading.ageMs!==null || reading.since!==null ||
          reading.seq!==null || reading.renewedAt!==null)fail(home.sessionId);
    }else if((home.owner===null ? reading.state!=='stopped' : !['idle','busy'].includes(reading.state)) ||
        reading.state==='busy' && !unchanged.includes(home.sessionId)) fail(home.sessionId);
  }
  if(!homes.some(h=>h.sessionId===target && (h.owner===null || replaying && h.owner!==null)))fail(target);
  for(const activity of census.busy)if(!unchanged.includes(activity.session))fail(activity.session);
}

export function requireSettledStops(state:MigrationState,machine?:Site['machine']):void {
  for (const target of state.targets) {
    if (machine && target.target!==machine) continue;
    for (const entry of target.history) {
      if (entry.intent.step!=='stop') continue;
      const result=entry.result;
      if (!entry.intent.session || !result || result.kind==='observe' ||
          (result.kind==='hold' || result.kind==='failed') && !['busy','explicit-failure'].includes(result.reason))
        throw Error(`stop-outcome-unknown:${entry.intent.session??target.target}`);
    }
  }
}

export function recoveryRows(state:MigrationState,site:Site,sessions:readonly Session[]):{stopped:Session[];unchanged:Session[]}{
  requireMigrationMode(state,state.spec.cut.mode);
  if (state.spec.cut.mode==='apply') requireApplyUnlatched(state);
  const target=state.targets.find(t=>t.target===site.machine), homes=state.spec.homes.filter(h=>h.machine===site.machine);
  if (!target || sessions.length!==homes.length || new Set(sessions.map(s=>s.home.sessionId)).size!==sessions.length ||
      sessions.some(s=>!homes.some(h=>same(h,s.home)))) throw Error('recovery-roster-mismatch');
  requireSettledStops(state,site.machine);
  const stopped:Session[]=[],unchanged:Session[]=[];
  for (const row of sessions) {
    const id=row.home.sessionId, attempts=target.history.filter(e=>e.intent.step==='stop' && e.intent.session===id);
    const successes=attempts.filter(e=>e.result?.kind==='success');
    if (successes.length>1) throw Error(`stop-outcome-conflict:${id}`);
    (successes.length?stopped:unchanged).push(row);
  }
  if (target.history.some(e=>e.intent.step==='stop' && !sessions.some(s=>s.home.sessionId===e.intent.session)))
    throw Error('recovery-roster-mismatch');
  return {stopped,unchanged};
}

/** Never infer a successful stop from an absent process. Only journaled success
 * authorizes a restart; all other settled rows must still have their old owner. */
export async function recoveryRoster(state:MigrationState,site:Site,sessions:readonly Session[],
  observe:(site:Site,rows:readonly Session[])=>Promise<ProcessSnapshot>):Promise<{stopped:Session[];unchanged:Session[]}> {
  const {stopped,unchanged}=recoveryRows(state,site,sessions);
  if (!unchanged.length) return {stopped,unchanged};
  let snapshot:ProcessSnapshot;
  try { snapshot=await observe(site,unchanged); }
  catch { throw Error(`recovery-owner-unverified:${unchanged[0].home.sessionId}`); }
  for (const saved of unchanged) {
    const id=saved.home.sessionId,owner=saved.home.owner,rows=snapshot.rows.filter(r=>r.presence.sessionId===id),row=rows[0];
    if (!owner || snapshot.boot!==saved.boot || snapshot.uid!==saved.uid || snapshot.rosterProblems?.some(p=>p.session===id) || rows.length!==1 ||
        row.process.kind!=='live' || !row.process.pi || row.process.uid!==saved.uid || row.process.pid!==owner.pid || row.process.birth!==owner.birth ||
        row.presence.pid!==owner.pid || row.presence.startIdentity!==owner.birth || !row.home || !same({...row.home,role:saved.home.role},saved.home) ||
        !row.terminal || row.terminal.id!==saved.terminal || row.terminal.core!==saved.core || row.terminal.cwd!==saved.cwd || row.terminal.createdAt!==saved.createdAt ||
        saved.placement && !same(row.terminal.placement,saved.placement))
      throw Error(`recovery-owner-unverified:${id}`);
  }
  return {stopped,unchanged};
}
