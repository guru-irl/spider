import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { main } from "../cli";
import { DEFAULT_LIMITS } from "../contracts";
import { getProvisionRemoteScript } from "../provision-remote-script";
import { boxPiLauncherDiagnostics, boxPiLauncherState } from "../box-pi-launcher";

const machineId = "00000000-0000-4000-8000-000000000002", hubMachineId = "00000000-0000-4000-8000-000000000001";
const marker = "# Installed by spider roam: `pi` on this box starts the roaming Pi with";
afterEach(() => vi.unstubAllEnvs());

function fixture() {
  const scratch = process.env.SPIDER_GLOBAL_ROOT;
  if (!scratch) throw new Error("Vitest fixture root unavailable");
  const home = realpathSync(mkdtempSync(join(scratch, "box home's-")));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const agentDir = join(home, "enrolled paths", "agent"), globalRoot = join(home, "enrolled paths", "global"), npmPrefix = join(home, "enrolled paths", "runtime");
  const bin = join(home, "bin"), launcher = join(bin, "pi"), pi = join(npmPrefix, "bin", "pi");
  const release = join(npmPrefix, "spider", "node_modules", "@guru-irl", "spider"), cli = join(release, "dist", "roam", "cli.mjs");
  for (const dir of [agentDir, join(globalRoot, "roam"), dirname(pi), join(release, "scripts"), join(release, "dist", "intercom")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const file of ["intercom-switchover.mjs", "extension-shim.mjs"]) copyFileSync(join(process.cwd(), "scripts", file), join(release, "scripts", file));
  writeFileSync(join(release, "dist", "extension.js"), "export default () => {};", { mode: 0o600 });
  writeFileSync(join(release, "dist", "intercom", "broker.mjs"), "", { mode: 0o600 });
  writeFileSync(join(agentDir, "settings.json"), "{}", { mode: 0o600 });
  writeFileSync(join(globalRoot, "roam", "machine.json"), JSON.stringify({ machineId }), { mode: 0o600 });
  writeFileSync(join(globalRoot, "roam", "config.json"), JSON.stringify({ role: "box", machineId, hubMachineId, coreUnit: "fixture.service" }), { mode: 0o600 });
  writeFileSync(pi, '#!/usr/bin/env node\nconsole.log([process.env.PI_CODING_AGENT_DIR, process.env.SPIDER_GLOBAL_ROOT, process.env.SPIDER_ROAM_PI, ...process.argv.slice(2)].join("\\n"));\n', { mode: 0o700 });
  function install(operationId = "fixture-op") {
    const input = JSON.stringify({ action: "switchover", operationId, machineId, home, agentDir, globalRoot, npmPrefix, pi, cli, node: process.execPath,
      maximum: DEFAULT_LIMITS.agentBytes, chunkBytes: DEFAULT_LIMITS.chunkBytes });
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", getProvisionRemoteScript()], {
      input, encoding: "utf8", env: { ...process.env, HOME: home },
    });
    expect(child.status, child.stderr).toBe(0);
    const response = JSON.parse(child.stdout);
    expect(response).toMatchObject({ value: { status: "migration-pending" } });
    return response.value;
  }
  async function doctor(path: string) {
    vi.stubEnv("HOME", home); vi.stubEnv("PATH", path);
    vi.stubEnv("SPIDER_ROAM_PI", pi); // Explicit runtime selection must not hide a bad PATH.
    vi.stubEnv("SPIDER_GLOBAL_ROOT", globalRoot);
    let stdout = "", stderr = "";
    await main(["roam", "doctor", "--json"], { out: text => { stdout += text; }, err: text => { stderr += text; } });
    expect(stdout, stderr).not.toBe("");
    const { value } = JSON.parse(stdout);
    expect(value.enabled, stdout).toBe(false);
    return (value.diagnostics as { reason: string; severity: string }[]).filter(row => row.reason.startsWith("pi-launcher-"));
  }
  return { home, bin, launcher, pi, agentDir, globalRoot, install, doctor };
}

it("installs a PATH launcher that supplies configured defaults and keeps explicit values and arguments", async () => {
  const f = fixture();
  expect(existsSync(f.bin)).toBe(false);
  f.install();
  expect(lstatSync(f.launcher).mode & 0o700).toBe(0o700);
  const launch = (env: NodeJS.ProcessEnv) => {
    const call = spawnSync("pi", ["with spaces", "--flag", "single'quote"], { encoding: "utf8", env: { PATH: f.bin, ...env } });
    expect(call.status, call.stderr).toBe(0);
    return call.stdout.trimEnd().split("\n");
  };
  const args = ["with spaces", "--flag", "single'quote"];
  expect(launch({})).toEqual([f.agentDir, f.globalRoot, f.pi, ...args]);
  expect(launch({ PI_CODING_AGENT_DIR: "", SPIDER_GLOBAL_ROOT: "/explicit/global", SPIDER_ROAM_PI: "/explicit/pi" }))
    .toEqual(["", "/explicit/global", "/explicit/pi", ...args]);
  expect(await f.doctor(f.bin)).toEqual([]);
});

it("launches Pi with the enrolled Node when the terminal PATH has no Node", () => {
  const f = fixture();
  writeFileSync(f.pi, '#!/usr/bin/env node\nconsole.log(JSON.stringify({ node: process.execPath, args: process.argv.slice(2) }));\n', { mode: 0o700 });
  f.install();
  const call = spawnSync(f.launcher, ["one argument"], { encoding: "utf8", env: { ...process.env, PATH: f.bin } });
  expect(call.status, call.stderr).toBe(0);
  expect(JSON.parse(call.stdout)).toEqual({ node: process.execPath, args: ["one argument"] });
});

it("refreshes the existing managed launcher on upgrade", () => {
  const f = fixture(); mkdirSync(f.bin, { mode: 0o700 });
  writeFileSync(f.launcher, `#!/bin/sh\n${marker}\nroot=/old/place\n`, { mode: 0o600 });
  f.install("upgrade");
  expect(readFileSync(f.launcher, "utf8")).not.toContain("/old/place");
  const installed = lstatSync(f.launcher);
  expect(installed.mode & 0o700).toBe(0o700);
  f.install("upgrade");
  expect(lstatSync(f.launcher).ino).toBe(installed.ino);
});

it.each(["regular file", "symbolic link"])("leaves a user's own launcher in place (%s) and warns", async kind => {
  const f = fixture(); mkdirSync(f.bin, { mode: 0o700 });
  const original = "#!/bin/sh\n# My own Pi launcher\nexit 0\n", userPi = join(f.home, "user-pi");
  if (kind === "symbolic link") {
    writeFileSync(userPi, original, { mode: 0o700 });
    symlinkSync(userPi, f.launcher);
  } else writeFileSync(f.launcher, original, { mode: 0o700 });
  const before = lstatSync(f.launcher);
  f.install("keep-custom");
  expect(lstatSync(f.launcher)).toMatchObject({ ino: before.ino, mode: before.mode });
  expect(readFileSync(f.launcher, "utf8")).toBe(original);
  expect(await f.doctor(f.bin)).toEqual([expect.objectContaining({ severity: "warning", reason: expect.stringMatching(/^pi-launcher-unmanaged:/) })]);
});

it("does not publish into a symbolic link used as the bin directory", async () => {
  const f = fixture(), customBin = join(f.home, "custom-bin");
  mkdirSync(customBin, { mode: 0o700 }); symlinkSync(customBin, f.bin);
  f.install();
  expect(existsSync(join(customBin, "pi"))).toBe(false);
  expect(await f.doctor(f.bin)).toEqual([
    expect.objectContaining({ severity: "warning", reason: expect.stringMatching(/^pi-launcher-unmanaged:/) }),
  ]);
});

it("warns and completes switchover if the launcher cannot be written", async () => {
  const f = fixture();
  chmodSync(f.home, 0o500);
  try {
    expect(f.install()).toMatchObject({ launcherWarning: true });
    expect(existsSync(join(f.globalRoot, "roam", "active-release.json"))).toBe(true);
    expect(await f.doctor("/usr/bin:/bin")).toEqual([
      expect.objectContaining({ reason: expect.stringMatching(/^pi-launcher-missing:/) }),
    ]);
  } finally { chmodSync(f.home, 0o700); }
});

it("reports a symlinked home as an unsafe directory rather than a custom launcher", () => {
  const f = fixture(), alias = join(dirname(f.home), `${f.home.split("/").at(-1)}-link`);
  symlinkSync(f.home, alias);
  onTestFinished(() => rmSync(alias, { force: true }));
  expect(boxPiLauncherDiagnostics(alias, "/usr/bin:/bin")[0].reason).toMatch(/^pi-launcher-unsafe-home:/);
});

it("remote doctor checks the login PATH instead of its non-login exec PATH", async () => {
  const f = fixture(); f.install();
  const shell = join(f.home, "login-shell");
  writeFileSync(shell, '#!/bin/sh\n[ "$1" = -l ] && [ "$2" = -c ] || exit 1\n. "$HOME/.profile"\nexec /bin/sh -c "$3"\n', { mode: 0o700 });
  writeFileSync(join(f.home, ".profile"), 'PATH="$HOME/bin:$PATH"; export PATH\n');
  vi.stubEnv("HOME", f.home); vi.stubEnv("SHELL", shell); vi.stubEnv("PATH", "/usr/bin:/bin");
  vi.stubEnv("SPIDER_GLOBAL_ROOT", f.globalRoot);
  let out = "", err = "";
  expect(await main(["roam", "observe", "doctor"], { out: text => { out += text; }, err: text => { err += text; } }), err).toBe(0);
  const rows = JSON.parse(out).value.diagnostics as { reason: string }[];
  expect(rows.filter(row => row.reason.startsWith("pi-launcher-"))).toEqual([]);
  writeFileSync(join(f.home, ".profile"), `PATH=${JSON.stringify(dirname(f.pi))}:"$HOME/bin":$PATH; export PATH\n`);
  out = "";
  expect(await main(["roam", "observe", "doctor"], { out: text => { out += text; }, err: text => { err += text; } }), err).toBe(0);
  expect(JSON.parse(out).value.diagnostics).toContainEqual(expect.objectContaining({ reason: expect.stringMatching(/^pi-launcher-path:/) }));
  vi.stubEnv("SHELL", join(f.home, "missing-shell")); out = "";
  expect(await main(["roam", "observe", "doctor"], { out: text => { out += text; }, err: text => { err += text; } }), err).toBe(0);
  expect(JSON.parse(out).value.diagnostics).toContainEqual(expect.objectContaining({ severity: "info", reason: expect.stringMatching(/^pi-launcher-path-unavailable:/) }));
});

it("warns when another executable shadows the managed launcher on PATH", async () => {
  const f = fixture(); mkdirSync(f.bin, { mode: 0o700 });
  writeFileSync(f.launcher, `#!/bin/sh\n${marker}\nexit 0\n`, { mode: 0o700 });
  expect(await f.doctor(`${dirname(f.pi)}:${f.bin}`)).toEqual([
    expect.objectContaining({ severity: "warning", reason: expect.stringMatching(/^pi-launcher-path:/) }),
  ]);
});

it('checks the exact box launcher without relying on the detached worker PATH',()=>{
  const {home,launcher,bin}=fixture();
  expect(boxPiLauncherState(home)).toBe('missing');
  mkdirSync(bin,{recursive:true,mode:0o700});
  writeFileSync(launcher,`#!/bin/sh\n${marker}\n`,{mode:0o700});
  expect(boxPiLauncherState(home)).toBe('ok');
  chmodSync(launcher,0o600);
  expect(boxPiLauncherState(home)).toBe('unsafe');
  chmodSync(launcher,0o700);chmodSync(bin,0o777);
  expect(boxPiLauncherState(home)).toBe('unsafe');
});
