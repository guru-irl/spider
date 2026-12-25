import { convertedFixture, REMOTE } from "./relocate-converted-fixture";
import { boxBorn } from "./relocate-box-origin-linked-fixture";
import { writeLocal } from "@spider/db-core/roam/local-state";
import { BOX } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { inspectBoxOrigin } from "../relocate/box-origin";
import type { SessionId } from "../relocate/types";

it("explains why a box session with native files must stay put", async () => {
  const f = await convertedFixture(), box = f.runtimes.get(BOX)!;
  vi.stubEnv("HOME", join(f.f.root, BOX));
  vi.stubEnv("PI_CODING_AGENT_DIR", join(f.f.root, BOX, "agent"));
  const before = readFileSync(f.nativeBox.projectFile);
  await expect(inspectBoxOrigin(REMOTE as SessionId, box.options)).rejects.toThrow(
    "This folder already has local Spider data. Keep this session here, or start a new Pi in a fresh folder.");
  expect(readFileSync(f.nativeBox.projectFile)).toEqual(before);
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
});

it("does not claim native data caused a missing private origin", async () => {
  const { f, box, id } = await boxBorn();
  vi.stubEnv("HOME", join(f.f.root, BOX));
  vi.stubEnv("PI_CODING_AGENT_DIR", join(f.f.root, BOX, "agent"));
  writeLocal(box.options.globalDb, "participant-origin", id, undefined);
  await expect(inspectBoxOrigin(id, box.options)).rejects.toThrow("unverified local session owner or transcript");
  expect(f.stops).toEqual([]); expect(f.launches).toEqual([]);
});
