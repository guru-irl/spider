import type { Artifact, Session } from "./deploy-wire";

export type RestartSelection = Pick<Session, 'provider' | 'model' | 'thinking'>;
export type RestartReference = { artifact:Artifact; from:{run:string;action:string;slot:string} };
export type RestartInputs = {
  version:1; generation:number; sessions:Session[]; selection:RestartSelection; census:RestartReference;
  pi:{path:string;sha256:string}; core:{socket:string;coreId:string}; expectedBuild:string;
  settingsSha256:string; selectionSha256:string; strict:'compatible'|'migration';
};
