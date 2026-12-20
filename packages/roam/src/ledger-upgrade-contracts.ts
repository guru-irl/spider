import type { Completion, Cut, Pin, Release, Sha, StoreAck } from "@spider/db-core/roam/upgrade-contracts";
import type { ManifestPart } from "./ledger-upgrade-inventory";
import type { CohortEvidence, FileVerdict, LegacyInventory } from "@spider/db-core/roam/upgrade-input";
import type { MachineId, Scope, StoreKey } from "@spider/db-core/roam/types";
import type { Peer } from "./contracts";
import type { RelocateHome, RelocateRequest, V0Result } from "./relocate/types";

export type { UpgradeHold } from "@spider/db-core/roam/upgrade-state";

export type { ManifestPart, CohortEvidence, FileVerdict };
export type InventoryBundle = Omit<CohortEvidence, "parts"> & {
  version: 1;
  parts: { sha256: string; content: ManifestPart }[];
  resolutions: never[];
};
export type UpgradePlan = {
  version: 1;
  bundleSha256: Sha;
  releaseDigest: Sha;
  generation: Sha;
  hub: MachineId;
  limit: number;
  resolutions: readonly [];
};

// Selection operates on the unwrapped contents. Only the strict inventory
// reader can supply the retained bundle and its independently computed findings.
type SelectionPart = {
  version: 1 | 2;
  cohort: string;
  machine: MachineId;
  sources: { globalRoot: string };
  files: readonly {
    path: string;
    scope: Scope | "unknown";
    kind: "present" | "missing" | "refused";
    inventory?: LegacyInventory;
  }[];
};
export type Manifest = {
  version: 1;
  cohort: string;
  parts: readonly SelectionPart[];
  evidence?: { bundle: InventoryBundle; plan: UpgradePlan; verdicts: FileVerdict[] };
  writers: readonly unknown[];
  stores: readonly unknown[];
  holders: readonly unknown[];
  resolutions: readonly Resolution[];
};
export type FileImpact = { machine: MachineId; file: string; root: string | null; reason: string };

export type Resolution = { session: string; store: string; root: string } & (
  { disposition: "convert"; home: MachineId } | { disposition: "backup-only" }
);
export type GateStage = "enter" | "initialize" | "mark" | "commit" | "resume";
export type VerifyLedger = (request: RelocateRequest, home: RelocateHome | null, stage: GateStage) => Promise<V0Result<void>>;
export type ProofContext = { version: 1; operation: string; manifest: Sha; generation: Sha; sender: Pin; receiver: Pin };
export type ProofStep = ProofContext & (
  { kind: "expect"; results: readonly Completion[] }
  | { kind: "verify"; results: readonly Completion[]; cuts: readonly Cut[] }
  | { kind: "release"; decisions: readonly Release[] }
);
export type ProofReply = ProofContext & (
  { kind: "expect"; homes: readonly Completion[] }
  | { kind: "verify"; ack: StoreAck }
  | { kind: "release"; roots: readonly string[] }
);
export type ExchangeSeed = (peer: Peer, key: StoreKey, step: ProofStep) => Promise<ProofReply>;
