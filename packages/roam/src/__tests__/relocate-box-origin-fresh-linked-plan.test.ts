import { boxBorn, BOX, HUB } from "./relocate-box-origin-linked-fixture";
import { join } from "node:path";
import { expect, it } from "vitest";
import { inspectBoxOrigin } from "../relocate/box-origin";
import { planBoxLanding } from "../relocate/box-landing";

it("uses the existing linked hub project for an older five-field origin", async () => {
  const { f, id, box } = await boxBorn();
  const priorHome = process.env.HOME, priorAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = join(f.f.root, BOX); process.env.PI_CODING_AGENT_DIR = join(f.f.root, BOX, "agent");
  let candidate: Awaited<ReturnType<typeof inspectBoxOrigin>>;
  try { candidate = await inspectBoxOrigin(id, box.options); }
  finally { process.env.HOME = priorHome; process.env.PI_CODING_AGENT_DIR = priorAgent; }
  expect(candidate).not.toBeNull();
  if (!candidate) throw new Error("fixture origin missing");
  const project = f.f.sources.find(source => source.machine === HUB)!.projects[0].project;
  expect(planBoxLanding(candidate, f.hub.options)).toEqual({ root: project, cwd: project, create: false });
}, 90_000);
