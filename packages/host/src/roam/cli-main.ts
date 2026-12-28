import { main as roamMain } from "@spider/roam/cli";
import { startProductionHub as startHub } from "@spider/roam/production-hub";
import { runV0Agent, startV0Hub } from "@spider/roam/relocate/runtime";
import { createUsagePull, exportUsage } from "./usage-sync";
import { createHostMoveBindings } from "./move-runtime";
import { createHostRoamPlacement } from "./readiness";
export function startProductionHub(root: string, options?: Parameters<typeof startHub>[1]): ReturnType<typeof startHub> {
  return startHub(root, { ...options, moveFactory: options?.moveFactory ?? createHostMoveBindings, placementFactory: options?.placementFactory ?? createHostRoamPlacement });
}
export async function main(argv: readonly string[], io: Parameters<typeof roamMain>[1], options?: Parameters<typeof roamMain>[2]): Promise<number> {
  return roamMain(argv, io, { ...options, v0: {
    ...options?.v0,
    hub: options?.v0?.hub ?? (root => startV0Hub(root, { pullUsage: createUsagePull(root) })),
    agent: options?.v0?.agent ?? (async (input, root) => {
      if (input && typeof input === "object" && "kind" in input && input.kind === "usage")
        return { ok: true, value: exportUsage(root, input, argv[0] === "--global-root") };
      return runV0Agent(input, root);
    }),
  }, moveFactory: options?.moveFactory ?? createHostMoveBindings, placementFactory: options?.placementFactory ?? createHostRoamPlacement });
}

export { ownMinimal, ownMinimal as ownMinimalWithPi } from "@spider/roam/deploy-min-owner";
export { runDeploySite } from "@spider/roam/deploy-min-site";
