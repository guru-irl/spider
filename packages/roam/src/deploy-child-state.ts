export type ChildResult = Extract<import('./fleet-migration').MigrationEvent,{kind:'result'}>;
export type ChildSuccess = Extract<ChildResult,{outcome:'success'}>;
export type ChildFailure = Extract<ChildResult,{outcome:'failed'|'unknown'|'unpublished'}> & {outcome:'failed'};
export type ChildPhase = 'act'|'observe';
export type ChildOwner = {pid:number;birth:string};
/** Only done and an explicit failure carry a journal result. All other states hold the intent open. */
export type ChildState =
  | {kind:'done';result:ChildSuccess}
  | {kind:'failed';reason:string;result:ChildFailure|null}
  | {kind:'inflight';phase:ChildPhase;started:ChildOwner}
  | {kind:'pending';phase:ChildPhase;reason:string}
  | {kind:'absent';phase:ChildPhase}
  | {kind:'unpublished';phase:ChildPhase;launch:'dispatching'|'never-started'|'possible'}
  | {kind:'orphan';phase:ChildPhase;started:ChildOwner};
