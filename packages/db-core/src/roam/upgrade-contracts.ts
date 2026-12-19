import type { LegacyInventory } from "./upgrade-input";
import type { ScopedPresentReceiver } from "./scoped-types";
import type { MachineId, Scope, StoreKey } from "./types";

/** Lowercase SHA-256 over canonical bytes, validated at the boundary. */
export type Sha = string & { readonly __sha256: unique symbol };
export type HomeHistory = { count: number; sha256: Sha };
export type Pin = { machine: MachineId; key: StoreKey; instance: LegacyInventory["file"]["instance"]; stream: string };
export type Cut = Pin & { through: number; digest: Sha };
export type Plan = { digest: Sha; hub: MachineId; holders: readonly Pin[] };
export type Source = { instance: LegacyInventory["file"]["instance"]; id: number; session: string; uuid: string; digest: Sha };
export type Selected = Source & { seq: number; text: string; created: number; updated: number | null };
export type Disposition = {
  instance: LegacyInventory["file"]["instance"]; id: string; digest: Sha; reason: string;
  kind: "convert" | "superseded" | "done" | "deleted" | "replica" | "retire" | "unresolved";
};
export type Binding = { project: string; root: string; input: Sha };
export type Origin = Binding & { home: Cut; epoch: number; history: HomeHistory };
export type HomeCut = (Origin & { kind: "home"; rows: readonly Selected[] })
  | (Origin & { kind: "waiting" })
  | (Binding & { kind: "native"; rows: readonly Selected[] });
export type Mapping = Source & { workId: string; number: number };
export type SeedRange = { after: number; through: number; ids: readonly string[] };
export type Completion = Origin & SeedRange & { count: number; envelopes: readonly Sha[]; rows: Sha; result: Sha };
export type RootProof = { kind: "waiting"; origin: Origin; expected: Completion | null }
  | { kind: "home"; value: Completion; mapping: readonly Mapping[] }
  | { kind: "native"; owner: Binding; mapping: readonly Mapping[]; rows: Sha; enrollment: Completion | null };
export type StoreProof = {
  version: 1; scope: Scope; instance: LegacyInventory["file"]["instance"]; machine: MachineId; key: string; stream: string | null;
} & (
  { kind: "fresh" | "noLegacy" } | { kind: "native" | "upgrade"; release: Sha; manifest: Sha;
    backup: Sha; inventory: Sha; roots: Sha; sessions?: readonly string[]; cut: Cut | null; dispositions: readonly Disposition[] }
);
export type HomeProof = { manifest: Sha; readback: Sha } & (
  { kind: "roaming"; pin: Pin; root: Extract<RootProof, { kind: "home" }> }
  | { kind: "native"; instance: LegacyInventory["file"]["instance"]; root: Extract<RootProof, { kind: "native" }> }
);
export type CheckedFile = {
  childRoots?: readonly { session: string; root: string }[];
  inventory: LegacyInventory; globalRoot: string; release: Sha; manifest: Sha;
  machine: MachineId; generation: Sha; roots: readonly HomeCut[]; dispositions: readonly Disposition[];
  homes: readonly HomeProof[]; plan: Plan | null;
};
export type Entry = { root: string; result: Sha } & ({ kind: "verified"; rows: Sha } | { kind: "held"; reason: string });
export type StoreAck = { receiver: ScopedPresentReceiver; manifest: Sha; generation: Sha; cuts: readonly Cut[]; entries: readonly Entry[] };
export type Release = { root: string; result: Sha; generation: Sha; receipts: Sha; tip: HomeHistory };
export type Gap = { sender: MachineId; stream: string; seq: number; id: string; digest: Sha; root: string | null; reason: string };
