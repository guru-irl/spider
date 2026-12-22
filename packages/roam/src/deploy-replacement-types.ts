import type { Artifact, Request, Site, Stage } from "./deploy-wire";
import type { InhibitionJournal, PinnedCoreRoute } from "./deploy-inhibit";

export type InstallRef = { artifact: Artifact; from: Stage["manifest"]["from"] };
export type PreparedReplacement = { commit(): void; abort(): void; wait?(): Promise<void> };
export type BeforePublish = (site: Site, prior: Artifact, from: Stage["manifest"]["from"], journal: InhibitionJournal,
  route: PinnedCoreRoute, at: Stage["manifest"]["from"]) => Promise<void>;
export type ReplacementPorts = {
  migration?: import('./deploy-migration-install').MigrationInstall;
  read(name: string): Promise<string | null>;
  prepare(name: string, before: string | null, after: string | null): Promise<PreparedReplacement>;
  beforePublish?: BeforePublish;
  gate(): Promise<void>;
  step(q: Request, ordinal: number, expected: string, work: () => Promise<void>): Promise<void>;
  save(q: Request, name: string, bytes: Buffer): Promise<InstallRef>;
  load(ref: InstallRef): Promise<Buffer>;
};
