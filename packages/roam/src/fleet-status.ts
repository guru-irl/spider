import type { Step, TargetState } from "./fleet-record";

type IO = { out(text: string): void; err(text: string): void };
type OpenRun = typeof import("./fleet-record").openRun;
type Next = Step | "observe" | "hold" | "done";

const states: readonly Next[] = ["preflight", "backup", "delivery", "pause", "stop", "install", "verify", "resume", "adoption", "observe", "hold", "done"];

/** Status is a snapshot, not an authorization to dispatch an action. */
export async function fleetStatus(directory: string, io: IO, open?: OpenRun): Promise<number> {
  let run: Awaited<ReturnType<OpenRun>>;
  try {
    const read = open ?? (await import("./fleet-record")).openRun;
    run = await read(directory);
  } catch (error) {
    const reason = error instanceof Error && error.message === "record-invalid" ? "record-invalid" : "unavailable";
    io.out(`${JSON.stringify({ version: 1, phase: "status", outcome: "hold", reason, counts: {} })}\n`);
    return 1;
  }

  const now = Date.now();
  const clockReason = now < run.lastAt ? "clock-uncertain" : now >= run.deadline ? "deadline" : null;
  const counts = Object.fromEntries(states.map(state => [state, 0])) as Record<Next, number>;
  let heldReason: string | undefined;
  const next = run.targets.map((target: TargetState) => {
    const last = target.history.at(-1);
    let state: Next = target.next;
    // Never present an unresolved or failed effect as a dispatchable action.
    if (last && (last.result === null || last.result.kind === "observe")) state = "observe";
    else if (last && (last.result?.kind === "failed" || last.result?.kind === "hold")) {
      state = "hold";
      heldReason ??= last.result.reason;
    } else if (clockReason && state !== "done" && state !== "hold") {
      state = "hold";
    }
    counts[state]++;
    return { target: target.target, next: state };
  });
  const clockBlocks = clockReason && counts.done !== run.targets.length;
  const outcome = counts.hold || clockBlocks ? "hold" : counts.done === run.targets.length ? "complete" : "pending";
  const reason = heldReason ?? (clockBlocks ? clockReason : counts.hold ? "unavailable" : counts.observe ? "unknown-effect" : "none");
  const result = { version: 1, run: run.spec.run, phase: "status", outcome, reason, deadline: run.deadline,
    advisory: true, counts, next: next.slice(0, 20), truncated: next.length > 20 };
  io.out(`${JSON.stringify(result)}\n`);
  return outcome === "hold" ? 1 : outcome === "pending" ? 3 : 0;
}
