import type { Db } from "@spider/db-core";
import { expect } from "vitest";

type Facts = Record<string, unknown[]>;

/** Expected additive changes only; every earlier field remains part of the comparison. */
export function withV6Metadata(facts: Facts): Facts {
  return {
    ...facts,
    calls: facts.calls.map(call => ({ ...call as Record<string, unknown>, thinking_level: null, provider_thinking_level: null, tool_call_id: null, tool_duration_ms: null })),
  };
}

/** Apply v7 after the v6 expectations, retaining every earlier field. */
export function withV7Metadata(facts: Facts): Facts {
  return { ...facts, calls: facts.calls.map(call => ({ ...call as Record<string, unknown>, execution_machine: null, managed_entry_key: null })) };
}

/** The old fixture has one unsequenced reading and no execution witnesses.
 * Migration installs an empty publisher pinned to the new local stream. */
export function legacyUsageFacts(db: Db): Facts {
  const source = db.prepare("SELECT collector,generation FROM usage_source WHERE id=1").get() as { collector: string; generation: string };
  expect(source.collector).toMatch(/^[a-f0-9]{32}$/);
  expect(source.generation).toMatch(/^[a-f0-9]{32}$/);
  return {
    usage_source: [{ id: 1, ...source, machine: null, history_revision: 0 }],
    account_assignments: [], history_dirty: [], call_conflicts: [], call_occurrences: [], live_witnesses: [],
    poll_attempts: [expect.objectContaining({ state: "legacy", interval_ms: null, sampled_at: 1000, credits_used: 7 })],
    usage_export_health: [{ id: 1, machine: null, collected_at: null, complete: 0 }],
    usage_export_state: [{ id: 1, ...source, enabled: 0, revision: 0, seed: 0, cursor: null, upper_id: null, goal: null, through: null, floor: 0, pruned: 0 }],
    usage_export_cuts: [], usage_export_invalid: [], usage_export_queue: [], usage_export_versions: [],
    usage_import_head: [], usage_import_peer: [], usage_import_receipt: [], usage_import_retired: [], usage_import_storage: [], usage_import_version: [],
    usage_projection_state: [{ id: 1, revision: 0, scope: null, published: null, target: null, cursors: "[]",
      gc_source: "", gc_generation: "", gc_more: 0, seed: 0, position: null, upper_id: null, key_goal: null }],
    usage_projection_dirty: [], usage_projection_edge: [], usage_projection_fact: [], usage_projection_identity: [],
    usage_projection_keys: [], usage_projection_midpoint: [], usage_projection_output: [], usage_projection_ranges: [],
  };
}
