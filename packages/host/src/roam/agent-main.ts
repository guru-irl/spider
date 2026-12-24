import { runPrivateAgent } from "@spider/roam/private-agent";
import { runV0Agent } from "@spider/roam/relocate/runtime";
import { exportUsage } from "./usage-sync";

export function main(root: string, explicitRoot: boolean): Promise<number> {
  return runPrivateAgent(root, ["roam", "agent", "--v0"], { out: text => process.stdout.write(text) }, async input => {
    if (input && typeof input === "object" && "kind" in input && input.kind === "usage")
      return { ok: true, value: exportUsage(root, input, explicitRoot) };
    return runV0Agent(input, root);
  });
}
