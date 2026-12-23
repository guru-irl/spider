const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A label and the wall-clock boundary when that label next changes. */
export function statusAge(createdAt: number, now: number): { label: string; nextAt: number } {
  const elapsed = Math.max(0, now - createdAt);
  if (elapsed < MINUTE) return { label: "just now", nextAt: createdAt + MINUTE };
  const [unit, suffix] = elapsed < HOUR ? [MINUTE, "m"] as const : elapsed < DAY ? [HOUR, "h"] as const : [DAY, "d"] as const;
  const count = Math.floor(elapsed / unit);
  return { label: `${count}${suffix} ago`, nextAt: createdAt + (count + 1) * unit };
}

/** A full relative age for report and work details. */
export function longAge(at: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - (Number.isFinite(at) ? at : now)) / MINUTE);
  if (!minutes) return "just now";
  const [count, unit] = minutes < 60 ? [minutes, "minute"] as const
    : minutes < 1440 ? [Math.floor(minutes / 60), "hour"] as const : [Math.floor(minutes / 1440), "day"] as const;
  return `${count} ${unit}${count === 1 ? "" : "s"} ago`;
}
