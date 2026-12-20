import { withAdmission } from "./maintenance";

/** A denied launch remains parked until the service manager stops this process. */
export async function startMaintenanceHub(root: string, start: () => Promise<{ stop(): Promise<void> }>): Promise<{ stop(): Promise<void> }> {
  const result = await withAdmission(root, start);
  if (result.admitted) return result.value;
  const timer = setInterval(() => {}, 2 ** 30);
  return { async stop() { clearInterval(timer); } };
}
