import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createHash } from "node:crypto";
import nodeFs, { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname } from "node:path";
import { scratchDbPath } from "@spider/db-core/testutil";
import { join } from "node:path";
import { renderSupervisorUnit } from "../systemd";
import { createManagerJobs } from "../maintenance-jobs";
import { createResumeMaintenance } from "../maintenance-resume";
import type { SavedPause } from "../maintenance-cli";
import * as processIdentity from "../../../subagents/src/process-identity";
import { hubServiceFile, hubServiceLabel } from "../launchd";

type State = { active: boolean; loaded: boolean; pid: number | null; birth: string | null; node: string; path: string; program: string };
function fixture(platform: "linux" | "darwin", nested = false) {
  const root = mkdtempSync(join(dirname(scratchDbPath("maintenance-jobs")), "maintenance-jobs-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  vi.stubEnv("HOME", root); onTestFinished(() => { vi.unstubAllEnvs(); });
  const directory = nested ? join(root, "parent", "LaunchAgents") : root;
  if (nested) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const labels = platform === "linux" ? ["spider-roam-supervisor.service", "spider-roam-supervisor-v0.service"]
    : [hubServiceLabel(root), hubServiceLabel(root, "v0")];
  const node = join(root, "node"), program = join(root, platform === "linux" ? "supervisor.mjs" : "cli.mjs");
  writeFileSync(node, "", { mode: 0o700 });
  const files = labels.map((label, i) => platform === "linux" ? join(directory, label) : hubServiceFile(root, directory, i ? "v0" : undefined));
  for (const [i, label] of labels.entries()) {
    const definition = platform === "linux" ? renderSupervisorUnit({ node, supervisor: program, coreUnit: "core.service", globalRoot: root, mode: i ? "v0" : undefined })
      : `<key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>${node}</string><string>${program}</string><string>roam</string><string>${i ? "hub-v0" : "hub"}</string></array><key>SPIDER_GLOBAL_ROOT</key><string>${root}</string>`;
    writeFileSync(files[i], definition, { mode: 0o600 });
  }
  const birth = (n: number) => platform === "linux" ? `linux:${n}` : `posix:Thu Jan  1 00:00:0${n === 111 ? 1 : n === 222 ? 2 : 3} 1970`;
  const original: State = { active: true, loaded: true, pid: 123, birth: birth(111), node, path: "/bin", program };
  const states: Record<string, State> = { [labels[0]]: { ...original }, [labels[1]]: { ...original, active: false, pid: null, birth: null } };
  const effects: string[][] = [];
  let oldAlive = false, loseReply = false, failEffect = false, keepAlive = false, keepLoaded = false, mutateDefinition = false, afterStart: Partial<State> = {};
  let changeParentAfterExit = false, changeParentOnLegacyPrint = false, changeParentOnNextPrint = false;
  const mutate = () => { if (mutateDefinition) { mutateDefinition = false; writeFileSync(files[0], readFileSync(files[0], "utf8") + "\n# changed\n"); } };
  const response = (value: string | Buffer, code = 0, error = "") => ({ code, stdout: Buffer.from(value), stderr: Buffer.from(error) });
  const processFor = (pid: number) => Object.values(states).find(s => s.active && s.pid === pid) ?? (pid === 123 && oldAlive ? original : undefined);
  const api = createManagerJobs({ platform, directory, uid: process.getuid!(), async run(argv) {
    if (argv[0] === "/usr/bin/systemctl" && argv[2] === "show") {
      mutate();
      const label = argv[3], state = states[label], index = labels.indexOf(label);
      if (!state) return response(`Id=${label}\nLoadState=not-found\nActiveState=inactive\nMainPID=0\nFragmentPath=\nDropInPaths=\nNeedDaemonReload=no\nTransient=no\n`);
      return response(`Id=${label}\nLoadState=loaded\nActiveState=${state.active ? "active" : "inactive"}\nMainPID=${state.pid ?? 0}\nFragmentPath=${files[index]}\nDropInPaths=\nNeedDaemonReload=no\nTransient=no\n`);
    }
    if (argv[0] === "/bin/launchctl" && argv[1] === "print") {
      mutate();
      const label = argv[2].slice(argv[2].lastIndexOf("/") + 1), state = states[label], index = labels.indexOf(label);
      if (changeParentOnNextPrint || changeParentOnLegacyPrint && label === "com.spider.roam.hub") {
        changeParentOnNextPrint = false; changeParentOnLegacyPrint = false; chmodSync(dirname(directory), 0o770);
      }
      if (!state?.loaded) return response("", 113, "Could not find service");
      return response(`gui/${process.getuid!()}/${label} = {
	path = ${files[index]}
	state = ${state.active ? "running" : "not running"}
	program = ${node}
${state.pid ? `\tpid = ${state.pid}\n` : ""}	resource coalition = {
		state = active
	}
	jetsam coalition = {
		state = active
	}
}
`);
    }
    if (argv[0] === "/usr/bin/systemctl" || argv[0] === "/bin/launchctl") {
      effects.push([...argv]);
      if (failEffect) { failEffect = false; return response("", 1); }
      const label = platform === "linux" ? argv[3] : labels.find(name => argv[3] === files[labels.indexOf(name)])!;
      const state = states[label], stopping = argv.includes("stop") || argv.includes("bootout");
      if (stopping) { const idle = !state.active; if (state.pid === 123) oldAlive = keepAlive; state.active = false; state.pid = null; state.birth = null; state.loaded = platform === "linux" || keepLoaded && idle; }
      else { Object.assign(state, { active: true, loaded: true, pid: label === labels[1] ? 457 : 456, birth: birth(222) }, afterStart); }
      if (loseReply) { loseReply = false; return response("", -1); }
      return response("");
    }
    if (argv[0] === "/bin/ps" && argv.includes("-A")) {
      if (changeParentAfterExit) { changeParentAfterExit = false; changeParentOnLegacyPrint = true; }
      return response(`0\n1\n${Object.values(states).filter(s => s.active).map(s => s.pid).join("\n")}\n${oldAlive ? "123\n" : ""}`);
    }
    if (argv[0] === "/bin/ps") {
      const pid = Number(argv[argv.indexOf("-p") + 1]), state = processFor(pid);
      if (!state) return response("", 1);
      if (argv.includes("lstart=")) return response(`${process.getuid!()} ${state.birth!.slice(6)}\n`);
      const mode = labels.indexOf(Object.keys(states).find(key => states[key] === state) ?? labels[0]) === 1 ? "hub-v0" : "hub";
      return response(`${state.node} ${state.program} roam ${mode} PATH=${state.path} SPIDER_GLOBAL_ROOT=${root} SPIDER_ROAM_HC=/Applications/Example App/tool\n`);
    }
    const pid = Number(/\/proc\/(\d+)/.exec(argv.at(-1) ?? "")?.[1]), state = processFor(pid);
    if (!state) return response("", 1);
    if (argv[0] === "/usr/bin/stat") return response(String(process.getuid!()));
    if (argv[0] === "/usr/bin/readlink") return response(`${state.node}\n`);
    if (argv[1].endsWith("/stat")) return response(`${pid} (node) ${["S", ...Array(18).fill("0"), state.birth!.slice(6)].join(" ")}\n`);
    if (argv[1].endsWith("/cmdline")) return response(`${state.node}\0${state.program}\0${state === states[labels[1]] ? "--v0\0" : ""}`);
    if (argv[1].endsWith("/environ")) return response(`PATH=${state.path}\0SPIDER_GLOBAL_ROOT=${root}\0`);
    throw new Error("unexpected command");
  }});
  return { root, directory, labels, files, states, effects, api, original,
    changeParentBeforeBootstrap() { changeParentAfterExit = true; },
    changeParentDuringObservation() { changeParentOnNextPrint = true; },
    keepAlive() { keepAlive = true; }, keepLoaded() { keepLoaded = true; }, loseReply() { loseReply = true; }, failEffect() { failEffect = true; }, changeDefinition() { mutateDefinition = true; },
    activateV0() { Object.assign(states[labels[1]], { active: true, loaded: true, pid: 789, birth: birth(333) }); },
    holdLock() { const dir = join(root, "roam", "locks", createHash("sha256").update("roam-hub").digest("hex")); mkdirSync(dir, { recursive: true, mode: 0o700 }); writeFileSync(join(dir, "ticket.json"), "{}"); },
    startWith(binding: Partial<State>) { afterStart = binding; },
    addLegacy() {
      const label = "com.spider.roam.hub", file = join(directory, `${label}.plist`);
      labels.push(label); files.push(file);
      states[label] = { ...original, pid: 789, birth: birth(333) };
      writeFileSync(file, `<key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>${node}</string><string>${program}</string><string>roam</string><string>hub</string></array><key>SPIDER_GLOBAL_ROOT</key><string>${root}</string>`, { mode: 0o600 });
    } };
}

it.each([0o770, 0o702, 0o1777])("rejects a launchd definition under a writable ancestor (%s)", async mode => {
  const f = fixture("darwin", true);
  chmodSync(dirname(f.directory), mode);
  await expect(f.api.observeJobs(f.root)).rejects.toThrow("job-unverified");
  expect(f.effects).toHaveLength(0);
});

it("rejects a launchd definition under a foreign-owned ancestor", async () => {
  const f = fixture("darwin", true), target = dirname(f.directory);
  const lstat = nodeFs.lstatSync, spy = vi.spyOn(nodeFs, "lstatSync");
  spy.mockImplementation(((path: Parameters<typeof lstat>[0], ...args: unknown[]) => {
    const stat = lstat(path, ...(args as []));
    return path === target ? new Proxy(stat, { get: (object, key) => key === "uid" ? process.getuid!() + 1 : Reflect.get(object, key) }) : stat;
  }) as typeof lstat);
  syncBuiltinESMExports();
  onTestFinished(() => { spy.mockRestore(); syncBuiltinESMExports(); });
  await expect(f.api.observeJobs(f.root)).rejects.toThrow("job-unverified");
  expect(f.effects).toHaveLength(0);
});

it("rejects an ancestor that becomes writable while a definition is observed", async () => {
  const f = fixture("darwin", true);
  f.changeParentDuringObservation();
  await expect(f.api.observeJobs(f.root)).rejects.toThrow("job-drift");
  expect(f.effects).toHaveLength(0);
});

it("does not bootstrap when a definition ancestor becomes writable after observation begins", async () => {
  const f = fixture("darwin", true), jobs = await f.api.observeJobs(f.root);
  expect(await f.api.drainJobs(f.root, jobs)).toEqual({ ok: true });
  f.changeParentBeforeBootstrap();
  expect(await f.api.restoreJobs(f.root, jobs)).toEqual({ ok: false, reason: "job-unverified" });
  expect(f.effects.some(args => args[1] === "bootstrap")).toBe(false);
});

it("rejects a launchd executable override hidden in an owned-looking plist", async () => {
  const f = fixture("darwin");
  writeFileSync(f.files[0], readFileSync(f.files[0], "utf8") + "<key>Program</key><string>/bin/false</string>");
  await expect(f.api.observeJobs(f.root)).rejects.toThrow("job-unverified");
  expect(f.effects).toHaveLength(0);
});

it.each(["ExecStartPre=/bin/false", 'Environment="SPIDER_GLOBAL_ROOT=/other"'])("rejects an unsafe unit directive %s", async extra => {
  const f = fixture("linux");
  writeFileSync(f.files[0], readFileSync(f.files[0], "utf8").replace("[Service]\n", `[Service]\n${extra}\n`));
  await expect(f.api.observeJobs(f.root)).rejects.toThrow("job-unverified");
  expect(f.effects).toHaveLength(0);
});

it.each([
  'Environment="PATH=/bin" "NODE_OPTIONS=--require=/evil"',
  'Environment="PATH=/bin" LD_PRELOAD=/evil',
  'Environment="PATH=/bin with spaces" "NODE_OPTIONS=--require=/evil"',
])("rejects extra environment assignments in %s", async extra => {
  const f = fixture("linux");
  writeFileSync(f.files[0], readFileSync(f.files[0], "utf8").replace("[Service]\n", `[Service]\n${extra}\n`));
  await expect(f.api.observeJobs(f.root)).rejects.toThrow("job-unverified");
  expect(f.effects).toHaveLength(0);
});

it("accepts multiple allowlisted environment assignments with quoted spaces", async () => {
  const f = fixture("linux");
  const extra = 'Environment="PATH=/bin with spaces" "HC_SESSION=session with spaces"';
  writeFileSync(f.files[0], readFileSync(f.files[0], "utf8").replace("[Service]\n", `[Service]\n${extra}\n`));
  await expect(f.api.observeJobs(f.root)).resolves.toHaveLength(2);
});

it("does not report drain while an idle launchd restarter is still loaded", async () => {
  const f = fixture("darwin"), jobs = await f.api.observeJobs(f.root);
  f.keepLoaded();
  expect(await f.api.drainJobs(f.root, jobs)).toEqual({ ok: false, reason: "drain-failed" });
});

it("includes a root-owned pre-scoping launchd job in the drain set", async () => {
  const f = fixture("darwin"); f.addLegacy();
  const jobs = await f.api.observeJobs(f.root);
  expect(jobs.map(job => job.label)).toContain("com.spider.roam.hub");
  expect(await f.api.drainJobs(f.root, jobs)).toEqual({ ok: true });
  expect(f.effects.some(args => args[1] === "bootout" && args[3] === join(f.root, "com.spider.roam.hub.plist"))).toBe(true);
});

describe.each(["linux", "darwin"] as const)("maintenance jobs on %s", platform => {
  it("holds when a successful stop leaves the old process alive", async () => {
    const f = fixture(platform), jobs = await f.api.observeJobs(f.root);
    f.keepAlive();
    expect(await f.api.drainJobs(f.root, jobs)).toEqual({ ok: false, reason: "drain-failed" });
    expect(f.effects.filter(args => args.includes("stop") || args.includes("bootout"))).toHaveLength(platform === "linux" ? 1 : 2);
  });

  it("drains and restores both active versions independently", async () => {
    const f = fixture(platform); f.activateV0();
    const jobs = await f.api.observeJobs(f.root);
    expect(jobs.filter(job => job.active)).toHaveLength(2);
    expect(await f.api.drainJobs(f.root, jobs)).toEqual({ ok: true });
    expect(await f.api.restoreJobs(f.root, jobs)).toEqual({ ok: true });
    expect(f.effects.filter(args => args.includes("start") || args.includes("bootstrap"))).toHaveLength(2);
  });

  it("reports an explicit manager stop failure separately from an unknown reply", async () => {
    const f = fixture(platform), jobs = await f.api.observeJobs(f.root);
    f.failEffect();
    expect(await f.api.drainJobs(f.root, jobs)).toEqual({ ok: false, reason: "drain-failed" });
    expect(f.states[f.labels[0]].active).toBe(true);
  });

  it("reobserves after a lost reply and leaves prior inactive jobs inactive", async () => {
    const f = fixture(platform), jobs = await f.api.observeJobs(f.root);
    f.loseReply();
    expect(await f.api.drainJobs(f.root, jobs)).toEqual({ ok: false, reason: "observe" });
    expect(await f.api.drainJobs(f.root, jobs)).toEqual({ ok: true });
    expect(await f.api.restoreJobs(f.root, jobs)).toEqual({ ok: true });
    expect(f.effects).toHaveLength(platform === "linux" ? 2 : 3);
    expect(f.states[f.labels[1]].active).toBe(false);
  });

  it("reobserves an interrupted start without issuing another start", async () => {
    const f = fixture(platform), jobs = await f.api.observeJobs(f.root);
    expect(await f.api.drainJobs(f.root, jobs)).toEqual({ ok: true });
    f.loseReply();
    expect(await f.api.restoreJobs(f.root, jobs)).toEqual({ ok: false, reason: "observe" });
    expect(await f.api.restoreJobs(f.root, jobs)).toEqual({ ok: true });
    expect(f.effects.filter(args => args.includes("start") || args.includes("bootstrap"))).toHaveLength(1);
  });

  it("rejects restoration that reports the original owner again", async () => {
    const f = fixture(platform), jobs = await f.api.observeJobs(f.root);
    expect(await f.api.drainJobs(f.root, jobs)).toEqual({ ok: true });
    f.startWith({ pid: f.original.pid, birth: f.original.birth });
    expect(await f.api.restoreJobs(f.root, jobs)).toEqual({ ok: false, reason: "job-drift" });
  });

  it.each([{node:"/other/node"}, {path:"/other"}, {program:"/other/cli.mjs"}])("holds on changed runtime binding %j", async drift => {
    const f = fixture(platform), jobs = await f.api.observeJobs(f.root);
    expect(await f.api.drainJobs(f.root, jobs)).toEqual({ ok: true });
    f.startWith(drift);
    expect(await f.api.restoreJobs(f.root, jobs)).toEqual({ ok: false, reason: "job-drift" });
  });

  it("does not stop a changed owner or accept a held service lock", async () => {
    const f = fixture(platform), jobs = await f.api.observeJobs(f.root);
    f.states[f.labels[0]].birth = platform === "linux" ? "linux:333" : "posix:Thu Jan  1 00:00:03 1970";
    expect(await f.api.drainJobs(f.root, jobs)).toEqual({ ok: false, reason: "job-drift" });
    expect(f.effects).toHaveLength(0);
    f.states[f.labels[0]].birth = f.original.birth;
    f.holdLock();
    expect(await f.api.drainJobs(f.root, jobs)).toEqual({ ok: false, reason: "drain-failed" });
  });

  it("rejects a definition changed during observation", async () => {
    const f = fixture(platform); f.changeDefinition();
    await expect(f.api.observeJobs(f.root)).rejects.toThrow("job-drift");
    expect(f.effects).toHaveLength(0);
  });

  it("rejects a foreign definition before any manager effect", async () => {
    const f = fixture(platform);
    writeFileSync(f.files[0], "foreign", { mode: 0o600 });
    await expect(f.api.observeJobs(f.root)).rejects.toThrow("job-unverified");
    expect(f.effects).toHaveLength(0);
  });
});

it("observes launchd's nested coalition state and idle jobs with spaced environment values", async () => {
  const f = fixture("darwin");
  const jobs = await f.api.observeJobs(f.root);
  expect(jobs).toHaveLength(2);
  expect(jobs.find(j => j.label === f.labels[0])).toMatchObject({ active: true, path: "/bin" });
  expect(jobs.find(j => j.label === f.labels[1])).toMatchObject({ active: false, path: "" });
});

it("does not prove an uncertain stop while the old process survives", async () => {
  const f = fixture("linux"), jobs = await f.api.observeJobs(f.root);
  f.keepAlive(); f.loseReply();
  expect(await f.api.drainJobs(f.root, jobs)).toEqual({ ok: false, reason: "observe" });
  expect(await f.api.verifyDrained(f.root, jobs)).toEqual({ ok: false, reason: "observe" });
});

it("does not prove a drain while an idle launchd job is still loaded", async () => {
  const f = fixture("darwin"), jobs = await f.api.observeJobs(f.root);
  f.loseReply();
  expect(await f.api.drainJobs(f.root, jobs)).toEqual({ ok: false, reason: "observe" });
  expect(await f.api.verifyDrained(f.root, jobs)).toEqual({ ok: false, reason: "observe" });
});

it("resumes through the real manager with an active and an inactive saved job", async () => {
  const f = fixture("linux"), jobs = await f.api.observeJobs(f.root);
  expect(await f.api.drainJobs(f.root, jobs)).toEqual({ ok: true });
  vi.spyOn(processIdentity, "processStartTime").mockReturnValue("fixture-start");
  vi.spyOn(process, "kill").mockImplementation(() => true);
  onTestFinished(() => { vi.restoreAllMocks(); });
  const run = "a1111111-1111-4111-8111-111111111111", machine = "b2222222-2222-4222-8222-222222222222", sha = "a".repeat(64);
  const record = { version: 1 as const, run, action: run, machine, releaseSha256: sha, rosterSha256: sha, observedAt: 100, expiresAt: 9000, preflight: "proof", authoritySha256: sha, loadersSha256: sha, inhibitionSha256: sha };
  const dir = join(f.root, "roam", "state"), file = join(dir, "resume.json");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const bytes = Buffer.from(JSON.stringify({ ...record, publication: "abort-before-publication", claimSha256: sha, readbackSha256: sha, originalSha256: sha, pauseSha256: sha }));
  writeFileSync(file, bytes, { mode: 0o600 });
  let saved: SavedPause = { record, jobs, phase: "drained" }, marker = true;
  const ok = { ok: true } as const;
  const resume = createResumeMaintenance({
    readSavedPause: async () => saved, savePause: async (_root, next) => { saved = next; },
    readPause: () => marker ? { version: 1, run } : null, endPause: async () => { marker = false; return "released"; },
    observeJobs: f.api.observeJobs, restoreJobs: f.api.restoreJobs,
    authorization: async () => ({ directory: dir, recordSha256: createHash("sha256").update(bytes).digest("hex"), pauseSha256: sha }),
    publication: async () => ok, readback: async () => ok, settle: async () => ok, now: () => 1000,
  });
  const messages: string[] = [];
  expect(await resume(f.root, run, file, { out: text => messages.push(text), err: text => messages.push(text) }), messages.join(" ")).toBe(0);
  expect(f.effects.filter(args => args.includes("start"))).toHaveLength(1);
  expect((await f.api.observeJobs(f.root)).map(j => j.active)).toEqual([true, false]);
});

it("preserves spaces in the effective launchd PATH", async () => {
  const f = fixture("darwin");
  f.states[f.labels[0]].path = "/bin:/Applications/Example App/bin";
  const jobs = await f.api.observeJobs(f.root);
  expect(jobs.find(j => j.label === f.labels[0])).toMatchObject({ active: true, path: "/bin:/Applications/Example App/bin" });
});
