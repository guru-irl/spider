import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { identity } from "../../../db-core/src/__tests__/fixtures/store-links";
import { contextRelocateFixture, mac, destination } from "./fixtures/stopped-relocate";
import type { RelocateId } from "../relocate/types";

it("moves beside a real existing checkout and returns without changing it", async () => {
  const f = await contextRelocateFixture({ startupRows: true }), parent = dirname(f.arrival);
  f.approve({ approvedParents: [{ path: parent, ...identity(parent), namePattern: "[a-z0-9-]+" }] });
  await f.git(f.cwd, "init", "-b", "main");
  await f.git(f.cwd, "add", "source-only.txt");
  await f.git(f.cwd, "commit", "-m", "Fixture repository");
  await f.git(parent, "clone", "--no-local", f.cwd, f.arrival);
  writeFileSync(join(f.arrival, "untracked.txt"), "keep existing work");
  const originalHead = (await f.git(f.arrival, "rev-parse", "HEAD")).toString();
  const result = await f.relocate();
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { home: { machineId: destination, state: "running" } } });
  if (!result.ok || !("placement" in result.value)) throw new Error("Move did not return a placement");
  expect(result.value.placement.cwd).toMatch(new RegExp(`^${parent}/arrival-roam-[0-9a-f]{8}$`));
  expect(readFileSync(join(f.arrival, "untracked.txt"), "utf8")).toBe("keep existing work");
  expect((await f.git(f.arrival, "rev-parse", "HEAD")).toString()).toBe(originalHead);
  expect(readFileSync(f.boxTranscript, "utf8")).toContain("destination folder may be empty or contain different files");
  const back = await f.relocate(mac);
  expect(back, JSON.stringify(back)).toMatchObject({ ok: true, value: { home: { machineId: mac, state: "running" } } });
  expect(f.launches).toEqual([destination, mac]);
  expect(readFileSync(join(f.arrival, "untracked.txt"), "utf8")).toBe("keep existing work");
}, 90_000);

it("re-proves a saved sibling decision instead of selecting a changed checkout on retry", async () => {
  const f = await contextRelocateFixture();
  const parent = dirname(f.arrival);
  f.approve({ approvedParents: [{ path: parent, ...identity(parent), namePattern: "[a-z0-9-]+" }] });
  mkdirSync(join(f.arrival, ".git"), { recursive: true });
  writeFileSync(join(f.arrival, "keep"), "original");
  const plan = await f.prepare("v0-11111111-1111-4111-8111-111111111111" as RelocateId);
  const selected = plan.destinationPlacement.cwd;
  expect(selected).toMatch(new RegExp(`^${parent}/arrival-roam-[0-9a-f]{8}$`));
  const request = f.calls.find(call => call.input.kind === "destination")?.input;
  if (!request || request.kind !== "destination") throw new Error("Missing destination request");
  renameSync(f.arrival, `${f.arrival}-original`); mkdirSync(f.arrival);
  writeFileSync(join(f.arrival, "keep"), "replacement");
  expect(await f.boxCall(request)).toMatchObject({ ok: true, value: { placement: { cwd: selected } } });
  expect(readFileSync(join(f.arrival, "keep"), "utf8")).toBe("replacement");
  expect(readFileSync(join(`${f.arrival}-original`, "keep"), "utf8")).toBe("original");
  renameSync(selected, `${selected}-original`); mkdirSync(selected);
  expect(await f.boxCall(request)).toMatchObject({ ok: false, refusal: { code: "destination-folder-exists" } });
  expect(f.launches).toEqual([]);
});
