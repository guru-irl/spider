import type { Artifact, Roster } from "./deploy-wire";
import type { Home } from "./fleet-record";

export const unprovenTurn = {state:'unproven',reason:'v14-no-turn-renewal'} as const;
export type TurnObservation = ({state:"idle"|"busy"|"unknown"|"stopped"}|typeof unprovenTurn) & {session:string;ageMs:number|null;seq:number|null;since:number|null;renewedAt:number|null;observedAt:number;boot:string;owner:{pid:number;birth:string}};
export type CensusStrictness = 'compatible'|'migration';
export type CensusResult = {homes:Home[];writers:Artifact;unknown:number;turns:readonly TurnObservation[];busy:Roster['busy'];strictness:CensusStrictness;valid:boolean};
export function ownersStopped(current:CensusResult):boolean {
  return current.valid && current.homes.every(home => home.owner === null) && current.turns.every(turn => turn.state === 'stopped');
}
export function requireMigrationQuiet(result:CensusResult):void {
  if (result.strictness !== 'migration' || !ownersStopped(result) || result.unknown !== 0 || result.busy.length) throw Error('migration-quiet-required');
}
