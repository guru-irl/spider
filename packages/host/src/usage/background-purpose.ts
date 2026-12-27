export type BackgroundPurpose = "status" | "choice" | "learning" | "memory" | "ledger" | "warming" | "other";

const purposes = new Map<string, BackgroundPurpose>([
  ["ledger-report", "status"],
  ["worker-routing", "choice"],
  ["learner", "learning"],
  ["skill-review", "learning"],
  ["skill-curate", "learning"],
  ["memory-review", "memory"],
  ["ledger-review", "ledger"],
  ["todo-review", "ledger"],
]);

export function knownAuxPurpose(purpose: string | null): BackgroundPurpose | undefined {
  return purpose === null ? undefined : purposes.get(purpose);
}
