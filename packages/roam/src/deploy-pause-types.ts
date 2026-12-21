import type { InhibitionJournal } from "./deploy-inhibit";
import type { TurnObservation } from "./deploy-roster";

export type Ref = InhibitionJournal;
export type Fence={binding:string;run:string;generation:number;startedAt:number;expiresAt:number};
export type Permit={fence:Fence; first:readonly TurnObservation[]; second:readonly TurnObservation[]; journal:Ref};
export type PauseObservation = {state:"not-started"}|({state:"closed";journal:Ref|null}|{state:"drained";journal:Ref;permit:Permit}|{state:"cancelled";reason:"busy"}) & Fence;
