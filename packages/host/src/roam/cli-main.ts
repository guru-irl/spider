import { main as roamMain } from "@spider/roam/cli";
import { startProductionHub as startHub } from "@spider/roam/production-hub";
import { createHostMoveBindings } from "./move-runtime";
import { createHostRoamPlacement } from "./readiness";
export function startProductionHub(root: string, options?: Parameters<typeof startHub>[1]): ReturnType<typeof startHub> {
  return startHub(root, { ...options, moveFactory: options?.moveFactory ?? createHostMoveBindings, placementFactory: options?.placementFactory ?? createHostRoamPlacement });
}
export async function main(argv: readonly string[], io: Parameters<typeof roamMain>[1], options?: Parameters<typeof roamMain>[2]): Promise<number> {
  if (argv[0] === "roam" && (argv[1] === "deploy" || argv[1] === "deploy-job")) await import("@spider/roam/deploy-hub-live");
  return roamMain(argv, io, { ...options, moveFactory: options?.moveFactory ?? createHostMoveBindings, placementFactory: options?.placementFactory ?? createHostRoamPlacement });
}
