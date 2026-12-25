import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { paths } from "@spider/db-core";
import { contextStoreLinks, localContextPlacement } from "../relocate/context-placement";
import { join } from "node:path";
import { expect, it } from "vitest";
import { HUB, BOX, WORK_KEY } from "../../../db-core/src/__tests__/fixtures/upgrade-plan";
import { OLD, OTHER, REPO, convertedFixture } from "./relocate-converted-fixture";
import { applicationTree, snapshotDatabase } from "./relocate-check-snapshot";

it("does not join stores or claim a final folder when checking a relay", async () => {
  const f = await convertedFixture({ liveHub: true });
  const moved = await f.hub.services.relocate({ sessionId: OLD, destinationMachine: BOX });
  expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true, value: { home: { machineId: BOX, state: "running" } } });
  const sourceStore = f.runtimes.get(BOX)!.options.ledger!.open(WORK_KEY);
  sourceStore.prepare("INSERT INTO runs(id,session_id,agent,status) VALUES ('check-writer',?,'worker','waiting')").run(OLD);
  const sourceOptions = f.runtimes.get(BOX)!.options, placement = localContextPlacement(OLD, sourceOptions)!;
  const scratch = paths.scratch("project", contextStoreLinks(placement, sourceOptions).project);
  const job = join(scratch, "bg", "check-job");
  mkdirSync(job, { recursive: true, mode: 0o700 });
  writeFileSync(join(job, "job.json"), JSON.stringify({ schema: 1, id: "check-job", cwd: placement.cwd,
    ownerSessionId: OLD, argv: ["node"], windowsHide: false, startedAt: new Date().toISOString() }), { mode: 0o600 });
  const target = f.runtimes.get(OTHER)!;
  const links = () => target.options.globalDb.prepare("SELECT * FROM roam_store_links ORDER BY store_key").all();
  const claims = () => {
    const path = join(target.options.root, "roam", "move-folders");
    return existsSync(path) ? readdirSync(path).sort() : [];
  };
  const home = await f.hub.homes.read(OLD), beforeLinks = links(), beforeClaims = claims();
  const source = f.runtimes.get(BOX)!;
  const databases = () => [f.hub.options.globalDb, source.options.globalDb, target.options.globalDb, sourceStore,
    f.hub.options.ledger!.open(WORK_KEY), f.hub.options.ledger!.open(REPO), source.options.ledger!.open(REPO)].map(snapshotDatabase);
  const beforeDatabases = databases(), beforeFiles = applicationTree(f.f.root);
  const beforeStops = [...f.stops], beforeLaunches = [...f.launches], beforeJoins = [...f.joinCalls];
  const kinds: string[] = [];
  f.onCall(kind => kinds.push(kind));
  process.env.HOME = join(f.f.root, HUB); process.env.PI_CODING_AGENT_DIR = f.f.root;
  const result = await f.hub.services.relocateCheck!({ sessionId: OLD, destinationMachine: OTHER });
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { sourceMachine: BOX, destinationMachine: OTHER,
    folder: join(f.f.root, OTHER, "workspaces", "project"), sourceState: expect.any(String),
    writers: expect.arrayContaining([expect.stringContaining("check-writer"), expect.stringContaining("check-job")]),
    policy: { freeBytes: expect.stringMatching(/^\d+$/), floorBytes: expect.any(Number) },
    stores: { linked: expect.any(Number), new: expect.any(Number) },
    notChecked: expect.arrayContaining([expect.stringContaining("Ledger proofs, store joins")]) } });
  expect(await f.hub.homes.read(OLD)).toEqual(home);
  expect(links()).toEqual(beforeLinks);
  expect(claims()).toEqual(beforeClaims);
  expect(databases()).toEqual(beforeDatabases);
  expect(applicationTree(f.f.root)).toEqual(beforeFiles);
  expect(existsSync(join(f.f.root, OTHER, "workspaces", "project"))).toBe(false);
  expect(f.joinCalls).toEqual(beforeJoins);
  expect(f.stops).toEqual(beforeStops);
  expect(f.launches).toEqual(beforeLaunches);
  expect(kinds).toEqual(["check-hello", "check-hello", "check-source", "check-destination"]);
}, 90_000);
