import { dirname, join } from "node:path";
import { scratchDbPath } from "@spider/db-core/testutil";
import { expect, it, onTestFinished, vi } from "vitest";
import { main } from "../cli";

const run = "a1111111-1111-4111-8111-111111111111";
function fixture() {
  const root = dirname(scratchDbPath("deploy-join-cli"));
  vi.stubEnv("SPIDER_GLOBAL_ROOT", root);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const output: string[] = [], errors: string[] = [];
  return { root, output, errors, io: { out: (s: string) => output.push(s), err: (s: string) => errors.push(s) } };
}

it("exposes the three command families in help", async () => {
  const f = fixture();
  expect(await main(["roam", "--help"], f.io)).toBe(0);
  expect(f.output.join("")).toContain("spider roam preflight --request <file>");
  expect(f.output.join("")).toContain("spider roam maintenance");
  expect(f.output.join("")).toContain("spider roam fleet");
});

it("dispatches compatible preflight and holds without trusted providers", async () => {
  const f = fixture();
  expect(await main(["roam", "preflight", "--request", join(f.root, "request.json")], f.io)).toBe(1);
  expect(JSON.parse(f.errors.join(""))).toMatchObject({ outcome: "hold", reason: "unavailable" });
});

it("dispatches resume and holds without independent authorization", async () => {
  const f = fixture();
  expect(await main(["roam", "maintenance", "resume", "--run", run, "--record", join(f.root, "record.json")], f.io)).toBe(1);
  expect(JSON.parse(f.errors.join(""))).toMatchObject({ phase: "resume", outcome: "hold", reason: "unavailable" });
});

it("dispatches fleet parsing without accessing a live run", async () => {
  const f = fixture();
  expect(await main(["roam", "fleet", "start"], f.io)).toBe(2);
  expect(f.errors.join("")).toBe("Use spider roam fleet status --run-dir <dir>.\n");
});

it.each(["preflight", "maintenance", "fleet"])("does not allow private root for %s", async family => {
  const f = fixture();
  expect(await main(["--global-root", f.root, "roam", family], f.io)).toBe(2);
});
