export const STATUS_NUDGE_KEY = "decisions.statusNudgeMinutes";
export const DEFAULT_STATUS_NUDGE_MINUTES = 20;

export function statusNudgeMinutes(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}
