import type { legacyHooks } from "./deploy-ledger-bootstrap";
import type { TrialInspection, SiteReadiness } from "./deploy-inspection-types";
import type { parseReleaseManifest } from "./deploy-release";
import type { inspectLegacyInstall } from "./deploy-site-physical";
import type { Request } from "./deploy-wire";
import type { WrapperGrant } from "./deploy-site-wrapper";

export type SiteBootstrap={
  hooks:ReturnType<typeof legacyHooks>;inspect:TrialInspection;release:ReturnType<typeof parseReleaseManifest>;
  installed():Promise<{boot:string;observed:Omit<Awaited<ReturnType<typeof inspectLegacyInstall>>,'legacyTree'>;legacyTree?:import('./deploy-site-physical').VerifiedLegacyTree;publication:'not-started'}>;
  readiness():Promise<SiteReadiness>;
  provision():Promise<import('./deploy-sync-provision').SyncGrant>;
  health():Promise<ReturnType<typeof import('./deploy-sync-process').readPinnedHealth>>;
  arm(q:Request,grant:Pick<WrapperGrant,'capability'|'journal'|'authorize'>):ReturnType<ReturnType<typeof legacyHooks>['restoreShim']>;
};
