import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createReplica } from "@spider/db-core/testutil";
import { expect, it, onTestFinished } from "vitest";
import { beginPeerOperation, publishVerifiedPeer } from "../deploy-mac-driver";
import { openJournal } from "../journal";
import { openPeerReservations } from "../peer-reservations";
import { withProvisionConfiguration } from "../provision-config";
import type { Peer } from "../contracts";
import type { Site } from "../deploy-wire";

it("holds an unbegun peer operation and publishes after the real journal begin", async () => {
  const machine = "10000000-0000-4000-8000-000000000001", f = createReplica("global", machine);
  onTestFinished(() => f.close());
  const roam = join(f.root, "roam"), config = join(roam, "config.json"), route = join(roam, "intercom-v0.json");
  const store = openPeerReservations(f.root), journal = openJournal(join(roam, "journal.db"));
  const paths = { node: "/bin/node", core: "/bin/hc", globalRoot: "/demo/root", npmPrefix: "/demo/npm", agentDir: "/demo/agent" };
  const write = (file: string, value: unknown) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  write(config, { enabled: true, role: "hub", machineId: machine, hubMachineId: machine, coreUnit: "launchd", limits: { peerConcurrency: 1 }, peers: [] });
  write(route, { version: 1, sendTo: [], acceptFrom: [] }); write(join(roam, "machine.json"), { machineId: machine });
  const saved = await withProvisionConfiguration(f.root, () => store.reserve({ alias: "box-a", paths, core: { local: "hub-core", remote: "box-a" }, operationId: "box-a-provision" }));
  const beforePeer: Peer = { alias: saved.alias, machineId: saved.machineId, node: paths.node, core: paths.core, globalRoot: paths.globalRoot,
    agentDir: paths.agentDir, pi: "/demo/npm/bin/pi", cli: "/demo/npm/old-cli.mjs" };
  const afterPeer = { ...beforePeer, cli: "/demo/npm/new-cli.mjs" }, before = { peer: beforePeer, route: beforePeer }, after = { peer: afterPeer, route: afterPeer };
  write(config, { enabled: true, role: "hub", machineId: machine, hubMachineId: machine, coreUnit: "launchd", limits: { peerConcurrency: 1 }, peers: [beforePeer] });
  write(route, { version: 1, sendTo: [beforePeer], acceptFrom: [] });
  const site: Site = { root: f.root, role: "hub", machine, agentDir: join(f.root, "agent"), runDir: join(roam, "deploy/runs") };
  const id = "deploy-test-operation", original = [readFileSync(config), readFileSync(route)];
  await expect(publishVerifiedPeer(site, before, after, id)).rejects.toThrow();
  expect([readFileSync(config), readFileSync(route)]).toEqual(original); expect(journal.lookupOperation(id)).toBeNull();
  await beginPeerOperation(site, id, before, after);
  expect(journal.lookupOperation(id)).toEqual({ machineId: beforePeer.machineId, state: "pending" });
  await publishVerifiedPeer(site, before, after, id);
  expect(JSON.parse(readFileSync(config, "utf8")).peers).toEqual([afterPeer]);
  expect(JSON.parse(readFileSync(route, "utf8")).sendTo).toEqual([afterPeer]);
  await beginPeerOperation(site, id, before, after);
  expect(journal.lookupOperation(id)).toEqual({ machineId: beforePeer.machineId, state: "pending" });
});
