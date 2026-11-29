import { expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { scratchDbPath } from "@spider/db-core/testutil";
import { renderSupervisorUnit } from "../systemd";

it("v0 supervisor mode lowers priority and backs off without changing the legacy unit", () => {
  const input = { node: "/home/agent/node", supervisor: "/home/agent/supervisor", coreUnit: "herdr-core.service", globalRoot: "/home/agent/data" };
  const ordinary = renderSupervisorUnit(input);
  const v0 = renderSupervisorUnit({ ...input, mode: "v0" });
  expect(v0).toBe(ordinary
    .replace('ExecStart="/home/agent/node" "/home/agent/supervisor"', 'ExecStart="/home/agent/node" "/home/agent/supervisor" --v0')
    .replace("RestartSec=10s\n", "RestartSec=10s\nNice=10\nIOSchedulingClass=idle\nRestartSteps=5\nRestartMaxDelaySec=5min\n"));
  const sections = v0.split("[Service]\n");
  expect(sections[0].split("\n").filter(line => line === "StartLimitIntervalSec=0")).toHaveLength(1);
  const service = sections[1].split("[Install]\n")[0].split("\n");
  for (const directive of ["Nice=10", "IOSchedulingClass=idle", "RestartSec=10s", "RestartSteps=5", "RestartMaxDelaySec=5min"]) {
    expect(service.filter(line => line === directive), directive).toHaveLength(1);
  }
});

it("v0 supervisor unit pins a custom hc and core socket", () => {
  const input = {node:"/home/agent/node",supervisor:"/home/agent/supervisor",coreUnit:"herdr-core.service",globalRoot:"/home/agent/data",mode:"v0" as const,
    herdr:{binary:"/home/agent/tools/hc",session:"work",socket:"/run/user/1000/work.sock"}};
  const lines = renderSupervisorUnit(input).split("\n");
  expect(lines).toContain('Environment="SPIDER_ROAM_HC=/home/agent/tools/hc"');
  expect(lines).toContain('Environment="HC_SESSION=work"');
  expect(lines).toContain('Environment="HC_SOCKET=/run/user/1000/work.sock"');
  expect(() => renderSupervisorUnit({...input,herdr:{...input.herdr,session:"../other"}})).toThrow();
});

it("v0 supervisor unit retains the destination's login PATH", () => {
  const input = {node:"/home/agent/node",supervisor:"/home/agent/supervisor",coreUnit:"herdr-core.service",globalRoot:"/home/agent/data",mode:"v0" as const,
    loginPath:"/home/agent/.local/bin:/usr/bin:/bin"};
  const line = renderSupervisorUnit(input).split("\n").find(part => part.includes('"PATH='));
  expect(line).toContain("/home/agent/.local/bin:");
});

it("renders a private login supervisor without dependencies on the core unit", () => {
  const parent = dirname(scratchDbPath("roam-systemd"));
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "unit-"));
  try {
    const coreFile = join(root, "herdr-core.service");
    writeFileSync(coreFile, "[Service]\nExecStart=/fixture/core\n", { mode: 0o600 });
    const coreUnitBefore = readFileSync(coreFile, "utf8");
    const unit = renderSupervisorUnit({ node: "/home/agent/bin/node", supervisor: "/home/agent/spider/supervisor.mjs", coreUnit: "herdr-core.service", globalRoot: "/home/agent/spider-data" });
    const lines = unit.split("\n");
    expect(lines.some(line => line.startsWith("After="))).toBe(false);
    expect(lines.some(line => line.startsWith("Requires="))).toBe(false);
    expect(lines.some(line => line.startsWith("PartOf="))).toBe(false);
    expect(lines).toContain("Restart=on-failure");
    expect(lines).toContain("RestartSec=10s");
    expect(lines).toContain("StartLimitIntervalSec=0");
    expect(lines).toContain("UMask=0077");
    expect(lines).toContain("WantedBy=default.target");
    expect(lines).toContain('ExecStart="/home/agent/bin/node" "/home/agent/spider/supervisor.mjs"');
    expect(lines).toContain('Environment="SPIDER_GLOBAL_ROOT=/home/agent/spider-data"');
    expect(readFileSync(coreFile, "utf8")).toBe(coreUnitBefore);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 5000);

it("quotes paths without expanding systemd specifiers or environment references", () => {
  const unit = renderSupervisorUnit({ node: '/home/agent/a %n/$node', supervisor: '/home/agent/quote"slash\\run', coreUnit: "herdr-core.service", globalRoot: '/home/agent/data %h' });
  expect(unit.split("\n")).toContain('ExecStart="/home/agent/a %%n/$$node" "/home/agent/quote\\"slash\\\\run"');
  expect(unit.split("\n")).toContain('Environment="SPIDER_GLOBAL_ROOT=/home/agent/data %%h"');
}, 5000);

it("records the provisioned absolute pi executable for supervisor launches", () => {
  const input = { node: "/home/agent/node", supervisor: "/home/agent/supervisor", coreUnit: "herdr-core.service", globalRoot: "/home/agent/data", pi: "/home/agent/.local/bin/pi" };
  expect(renderSupervisorUnit(input).split("\n")).toContain('Environment="SPIDER_ROAM_PI=/home/agent/.local/bin/pi"');
  expect(() => renderSupervisorUnit({ ...input, pi: "pi" })).toThrow();
}, 5000);

it("refuses relative paths and unit or line injection", () => {
  const safe = { node: "/home/agent/node", supervisor: "/home/agent/supervisor", coreUnit: "herdr-core.service", globalRoot: "/home/agent/data" };
  expect(() => renderSupervisorUnit({ ...safe, node: "node" })).toThrow();
  expect(() => renderSupervisorUnit({ ...safe, supervisor: "/home/agent/run\nExecStart=/bin/false" })).toThrow();
  expect(() => renderSupervisorUnit({ ...safe, globalRoot: "/home/agent/data\rEnvironment=BAD" })).toThrow();
  expect(() => renderSupervisorUnit({ ...safe, coreUnit: "herdr-core.service\nBefore=other.service" })).toThrow();
  expect(() => renderSupervisorUnit({ ...safe, coreUnit: "../other.service" })).toThrow();
}, 5000);
