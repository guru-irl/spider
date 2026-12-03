// SPDX-License-Identifier: MIT
export function planRootShards(root: string, count: number, maxWorkers?: number): {
  shards: readonly (readonly string[])[];
  oldPath: ReadonlySet<string>;
  maxWorkers: number;
};
