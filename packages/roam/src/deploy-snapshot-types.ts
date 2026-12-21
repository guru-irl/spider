import type { KnownPiChild, ObservedPiChild } from "./deploy-child-types";
import type { ProcessSnapshot } from "./deploy-processes";
import type { Digest } from "./fleet-record";

export type StrictSnapshot = ProcessSnapshot & { children?:readonly ObservedPiChild[]; childPins?:readonly KnownPiChild[]; brokers: readonly { pid: number; birth: string; clients: readonly string[] }[]; coverage: Digest };
