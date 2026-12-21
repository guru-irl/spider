import type { Digest } from "./fleet-record";

export const knownPiChildKinds = ['broker', 'embedding', 'subagent', 'mcp'] as const;
export type KnownPiChildKind = typeof knownPiChildKinds[number];
export type ChildIdentity = { session: string; pid: number; birth: string; argv0: string };
export type KnownPiChild = ChildIdentity & (
  { kind: Exclude<KnownPiChildKind, 'mcp'>; argvPrefix: readonly string[] } |
  { kind: 'mcp'; argvSha256: Digest }
);
export type ObservedPiChild = { session: string; pid: number; birth: string; argv: readonly string[] };
