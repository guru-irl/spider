import { withAdmission } from "./maintenance";
import { readAdmission } from "./deploy-admission";

type Parked = { stop(): Promise<void>; failed: Promise<never> };
function parked(): Parked {
  const timer = setInterval(() => {}, 2 ** 30);
  return { failed: new Promise<never>(() => {}), async stop() { clearInterval(timer); } };
}

/** A denied launch remains parked until the service manager stops this process. */
export async function startServiceOrPark<T extends { stop(): Promise<void> }>(root: string, start: () => Promise<T>): Promise<T | Parked> {
  let starting = false;
  try {
    const result = await withAdmission(root, async () => {
      let admitted: boolean;
      try {
        const state = await readAdmission(root);
        admitted = state.state === "valid" && state.mode === "normal";
      } catch { return null; }
      if (!admitted) return null;
      starting = true;
      return start();
    });
    return result.admitted && result.value !== null ? result.value : parked();
  } catch (error) {
    if (starting || (error as NodeJS.ErrnoException)?.code === "ENOENT") throw error;
    return parked();
  }
}
export function startMaintenanceHub(root: string, start: () => Promise<{ stop(): Promise<void> }>): Promise<{ stop(): Promise<void> }> {
  return startServiceOrPark(root, start);
}
