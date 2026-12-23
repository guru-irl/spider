import { main as roamMain } from "@spider/roam/cli";
import { startProductionHub as startHub } from "@spider/roam/production-hub";
import { createProcessInventory } from "../herdr/process-inventory";
import { createHostMoveBindings } from "./move-runtime";
import { createHostRoamPlacement } from "./readiness";
export function startProductionHub(root: string, options?: Parameters<typeof startHub>[1]): ReturnType<typeof startHub> {
  return startHub(root, { ...options, moveFactory: options?.moveFactory ?? createHostMoveBindings, placementFactory: options?.placementFactory ?? createHostRoamPlacement });
}
export async function main(argv: readonly string[], io: Parameters<typeof roamMain>[1], options?: Parameters<typeof roamMain>[2]): Promise<number> {
  if (argv[0] === "roam" && (argv[1] === "deploy" || argv[1] === "deploy-job")) {
    const { registerDeploy } = await import("@spider/roam/deploy-hub-live");
    registerDeploy(createProcessInventory);
  }
  return roamMain(argv, io, { ...options, moveFactory: options?.moveFactory ?? createHostMoveBindings, placementFactory: options?.placementFactory ?? createHostRoamPlacement });
}

export { ownMinimal } from "@spider/roam/deploy-min-owner";
export { runDeploySite } from "@spider/roam/deploy-min-site";
