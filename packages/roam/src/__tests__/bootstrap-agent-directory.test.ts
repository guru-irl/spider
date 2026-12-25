import { afterEach, expect, it } from "vitest";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { runInNewContext } from "node:vm";
import * as bootstrap from "../bootstrap-script";
import { getProvisionRemoteScript } from "../provision-remote-script";
import { selectedSettingsDigests } from "../selected-files";

const settingsSource = (bootstrap as { BOOTSTRAP_SETTINGS_SCRIPT?: string }).BOOTSTRAP_SETTINGS_SCRIPT;
const source = (bootstrap as { BOOTSTRAP_AGENT_DIRECTORY_SCRIPT?: string }).BOOTSTRAP_AGENT_DIRECTORY_SCRIPT;
const roots: string[] = [];
function fixture() {
  const scratch = join(process.cwd(), ".spider", "scratch"); mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, "agent-directory-")); roots.push(root);
  const home = join(root, "home dir"), bin = join(root, "bin");
  mkdirSync(home, { mode: 0o700 }); mkdirSync(bin, { mode: 0o700 });
  const systemctl = join(bin, "systemctl");
  writeFileSync(systemctl, '#!/bin/sh\n[ "$1" = --user ] && [ "$2" = show-environment ] || exit 2\n[ "$FIXTURE_SYSTEMD_FAIL" = 1 ] && exit 1\nprintf "%s" "$FIXTURE_SYSTEMD_ENV"\n');
  chmodSync(systemctl, 0o700);
  function run(agentDir?: string, manager = "", fail = false, requestedHome = home, cwd = home, configured?: string, prelude = "") {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PATH: bin, FIXTURE_SYSTEMD_ENV: manager, FIXTURE_SYSTEMD_FAIL: fail ? "1" : "0" };
    if (agentDir === undefined) delete env.PI_CODING_AGENT_DIR; else env.PI_CODING_AGENT_DIR = agentDir;
    const child = spawnSync(process.execPath, ["-e", prelude + source!], { input: JSON.stringify({ home: requestedHome, ...(configured ? { agentDir: configured } : {}) }), cwd, env, encoding: "utf8", timeout: 3000 });
    expect(child.status).toBe(0); expect(child.stderr).toBe("");
    return { reply: JSON.parse(child.stdout) as { version: number; kind: string; value: string }, output: child.stdout };
  }
  return { root, home, run };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function probeManager(agentDir: string, manager: string): string {
  const home = "/home/fixture", request = JSON.stringify({ home, agentDir });
  let output = "";
  const fs = {
    readFileSync(fd: number) { if (fd !== 0) throw new Error("unexpected read"); return request; },
    realpathSync(file: string) { if (file !== home && file !== agentDir) throw new Error("unexpected path"); return file; },
    lstatSync(file: string) {
      if (file !== agentDir) throw new Error("unexpected path");
      return { isSymbolicLink: () => false, isDirectory: () => true, uid: 1000, mode: 0o700 };
    },
  };
  const modules: Record<string, unknown> = {
    "node:fs": fs, "node:os": { homedir: () => home }, "node:path": posix, "node:url": { fileURLToPath },
    "node:child_process": { spawnSync(command: string, args: string[]) {
      if (command !== "systemctl" || args.join(" ") !== "--user show-environment") throw new Error("unexpected command");
      return { status: 0, stdout: manager };
    } },
  };
  runInNewContext(source!, { require: (name: string) => modules[name], process: { env: {}, cwd: () => home, getuid: () => 1000,
    stdout: { write(value: string) { output += value; } } } }, { timeout: 1000 });
  return (JSON.parse(output) as { value: string }).value;
}

it.each(["settings preview", "provisioning"] as const)("%s starts without installed packages", kind => {
  const f = fixture(), agentDir = join(f.home, ".pi", "agent"), hook = join(f.root, "builtins-only.mjs");
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  writeFileSync(hook, `import { registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, next) {
  if (!specifier.startsWith("node:") && !specifier.startsWith("data:text/javascript;base64,")) throw new Error("external module unavailable: " + specifier);
  return next(specifier, context);
} });\n`);
  const settings = kind === "settings preview";
  const input = settings ? { home: f.home, agentDir, paths: [["defaultThinkingLevel"]], maximum: 1024 * 1024 } : {};
  const child = spawnSync(process.execPath, ["--import", hook, settings ? "--input-type=module-typescript" : "--input-type=module", "-e", settings ? settingsSource! : getProvisionRemoteScript()], {
    input: JSON.stringify(input), cwd: f.home, env: { ...process.env, HOME: f.home }, encoding: "utf8", timeout: 3000,
  });
  expect(child.status, child.stderr).toBe(0);
  const reply = JSON.parse(child.stdout);
  if (settings) expect(reply).toMatchObject({ version: 1, kind: "settings-preview", value: { digests: [null] } });
  else expect(reply).toEqual({ version: 1, kind: "provision", error: "invalid-request" });
});

it("probes selected box settings through a fixed read-only program", () => {
  expect(settingsSource).toBeTypeOf("string");
  const f = fixture(), agentDir = join(f.home, ".pi", "agent"); mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  const target = join(agentDir, "settings.json"), existing = '{"theme":"old-value","defaultModel":"same-value","defaultProjectTrust":"never"}';
  writeFileSync(target, existing, { mode: 0o600 });
  const entries = selectedSettingsDigests({ path: "settings.json", bytes: Buffer.from('{"theme":"new-value","defaultModel":"same-value"}'), mode: 0o600 });
  const child = spawnSync(process.execPath, ["--input-type=module-typescript", "-e", settingsSource!], {
    input: JSON.stringify({ home: f.home, agentDir, paths: entries.map(entry => entry.path), maximum: 1024 * 1024 }), cwd: f.home,
    env: { ...process.env, HOME: f.home }, encoding: "utf8", timeout: 3000,
  });
  expect(child.status).toBe(0); expect(child.stderr).toBe("");
  const reply = JSON.parse(child.stdout) as { version: number; kind: string; value: { fingerprint: string; digests: (string | null)[] } };
  expect(reply).toMatchObject({ version: 1, kind: "settings-preview", value: { fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) } });
  expect(reply.value.digests).toHaveLength(entries.length);
  expect(entries.filter((entry, index) => entry.sha256 !== reply.value.digests[index]).map(entry => entry.path.join("."))).toEqual(["theme"]);
  expect(child.stdout).not.toContain("old-value"); expect(child.stdout).not.toContain("new-value"); expect(child.stdout).not.toContain("same-value");
  expect(readFileSync(target, "utf8")).toBe(existing); expect(existsSync(`${target}.spider-roam.bak`)).toBe(false);
});

it("refuses requests to hash unlisted box settings", () => {
  const f = fixture(), agentDir = join(f.home, ".pi", "agent"); mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  const target = join(agentDir, "settings.json"), original = '{"defaultProjectTrust":"never"}'; writeFileSync(target, original, { mode: 0o600 });
  const child = spawnSync(process.execPath, ["--input-type=module-typescript", "-e", settingsSource!], {
    input: JSON.stringify({ home: f.home, agentDir, paths: [["defaultProjectTrust"]], maximum: 1024 * 1024 }), cwd: f.home,
    env: { ...process.env, HOME: f.home }, encoding: "utf8", timeout: 3000,
  });
  expect(child.status).toBe(0); expect(JSON.parse(child.stdout)).toEqual({ version: 1, kind: "settings-preview", error: "invalid-settings-preview" });
  expect(child.stdout).not.toContain("never"); expect(readFileSync(target, "utf8")).toBe(original);
});

it("reports invalid box settings without changing them during the read-only preview", () => {
  expect(settingsSource).toBeTypeOf("string");
  const f = fixture(), agentDir = join(f.home, ".pi", "agent"); mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  const target = join(agentDir, "settings.json"); writeFileSync(target, "[broken", { mode: 0o600 });
  const entries = selectedSettingsDigests({ path: "settings.json", bytes: Buffer.from('{"theme":"sample"}'), mode: 0o600 });
  const child = spawnSync(process.execPath, ["--input-type=module-typescript", "-e", settingsSource!], {
    input: JSON.stringify({ home: f.home, agentDir, paths: entries.map(entry => entry.path), maximum: 1024 * 1024 }), cwd: f.home,
    env: { ...process.env, HOME: f.home }, encoding: "utf8", timeout: 3000,
  });
  expect(child.status).toBe(0); expect(JSON.parse(child.stdout)).toEqual({ version: 1, kind: "settings-preview", error: "invalid-destination-settings" });
  expect(readFileSync(target, "utf8")).toBe("[broken"); expect(existsSync(`${target}.spider-roam.bak`)).toBe(false);
});

it("accepts only overrides that resolve to the default pi agent directory", () => {
  expect(source).toBeTypeOf("string");
  const f = fixture(), expected = { version: 1, kind: "agent-directory", value: "default" };
  expect(f.run().reply).toEqual(expected);
  expect(f.run("~/.pi/agent").reply).toEqual(expected);
  expect(f.run(".pi/agent").reply).toEqual(expected);
  expect(f.run(pathToFileURL(join(f.home, ".pi", "agent")).href).reply).toEqual(expected);
  expect(f.run(undefined, "PI_CODING_AGENT_DIR=~/.pi/agent\n").reply).toEqual(expected);
});

it("detects a custom target or user-manager environment without revealing values", () => {
  expect(source).toBeTypeOf("string");
  const f = fixture(), secret = join(f.home, "fixture-secret");
  const target = f.run(secret, "OTHER_SECRET=fixture-secret\n");
  expect(target.reply.value).toBe("custom"); expect(target.output).not.toContain("fixture-secret");
  const manager = f.run(undefined, `PI_CODING_AGENT_DIR=${secret}\nOTHER_SECRET=fixture-secret\n`);
  expect(manager.reply.value).toBe("custom"); expect(manager.output).not.toContain("fixture-secret");
  expect(f.run(".pi/agent", "", false, f.home, f.root).reply.value).toBe("custom");
  expect(f.run(undefined, "", false, join(f.home, "other")).reply.value).toBe("custom");
});

it("fails closed if the user-manager environment cannot be read", () => {
  expect(source).toBeTypeOf("string");
  const f = fixture();
  expect(f.run(undefined, "", true).reply.value).toBe("unknown");
});


it("requires the configured directory to exist and match the launching process", () => {
  const f = fixture(), agent = join(f.home, "custom-agent");
  expect(f.run(agent, `PI_CODING_AGENT_DIR=${agent}\n`, false, f.home, f.home, agent).reply.value).toBe("custom");
  mkdirSync(agent, { mode: 0o700 });
  expect(f.run(agent, `PI_CODING_AGENT_DIR=${agent}\n`, false, f.home, f.home, agent).reply.value).toBe("default");
  expect(f.run(undefined, `PI_CODING_AGENT_DIR=${agent}\n`, false, f.home, f.home, agent).reply.value).toBe("default");
  expect(f.run(agent, "", false, f.home, f.home, agent).reply.value).toBe("default");
  expect(f.run(agent, "PI_CODING_AGENT_DIR=\n", false, f.home, f.home, agent).reply.value).toBe("default");
  expect(f.run(agent, `PI_CODING_AGENT_DIR=${join(f.home, "other-agent")}\n`, false, f.home, f.home, agent).reply.value).toBe("custom");
  expect(f.run(agent, `PI_CODING_AGENT_DIR=${agent}\nPI_CODING_AGENT_DIR=${agent}\n`, false, f.home, f.home, agent).reply.value).toBe("unknown");
  expect(f.run(join(f.home, "wrong"), `PI_CODING_AGENT_DIR=${agent}\n`, false, f.home, f.home, agent).reply.value).toBe("custom");
  expect(f.run(agent, `PI_CODING_AGENT_DIR=${agent}\n`, true, f.home, f.home, agent).reply.value).toBe("unknown");
});

it.each([['unset', undefined], ['empty', '']] as const)("accepts a private configured agent directory with %s exec override", (_label, override) => {
  const f = fixture(), agent = join(f.home, "custom-agent"); mkdirSync(agent, { mode: 0o700 });
  expect(f.run(override, "", false, f.home, f.home, agent).reply)
    .toEqual({ version: 1, kind: "agent-directory", value: "default" });
  expect(f.run(override, "PI_CODING_AGENT_DIR=~/.pi/agent\n", false, f.home, f.home, agent).reply.value).toBe("custom");
});

it("accepts shell-quoted manager values with spaces without evaluating them", () => {
  const agent = "/home/fixture/custom agent";
  for (const quoted of [`'${agent}'`, `"${agent}"`]) {
    expect(probeManager(agent, `PI_CODING_AGENT_DIR=${quoted}\n`)).toBe("default");
  }
  expect(probeManager(agent, "PI_CODING_AGENT_DIR='/home/fixture/wrong agent'\n")).toBe("custom");
  expect(probeManager(agent, `PI_CODING_AGENT_DIR='${agent}\n`)).not.toBe("default");
  expect(probeManager(agent, `PI_CODING_AGENT_DIR="${agent}\\q"\n`)).not.toBe("default");
  expect(probeManager(agent, 'PI_CODING_AGENT_DIR="$(unexpected-command)"\n')).not.toBe("default");
});

it("accepts escaped literal dollar signs in a double-quoted manager value", () => {
  const agent = "/home/fixture/agent$dir", quoted = `"${agent.replace("$", "\\$")}"`;
  expect(probeManager(agent, `PI_CODING_AGENT_DIR=${quoted}\n`)).toBe("default");
  expect(probeManager(agent, `PI_CODING_AGENT_DIR="${agent}"\n`)).not.toBe("default");
});

it("accepts a configured exec override that resolves to the same directory", () => {
  const f = fixture(), agent = join(f.home, "custom-agent"), cwd = join(f.home, "work");
  mkdirSync(agent, { mode: 0o700 }); mkdirSync(cwd, { mode: 0o700 });
  expect(f.run("../custom-agent", "", false, f.home, cwd, agent).reply.value).toBe("default");
});

it("refuses a conflicting exec override for a configured directory", () => {
  const f = fixture(), agent = join(f.home, "custom-agent"); mkdirSync(agent, { mode: 0o700 });
  expect(f.run("~/.pi/agent", "", false, f.home, f.home, agent).reply.value).toBe("custom");
});

it("accepts a repairable configured agent directory without changing it", () => {
  const f = fixture(), agent = join(f.home, "custom-agent"); mkdirSync(agent, { mode: 0o700 }); chmodSync(agent, 0o775);
  expect(f.run(agent, `PI_CODING_AGENT_DIR=${agent}\n`, false, f.home, f.home, agent).reply)
    .toEqual({ version: 1, kind: "agent-directory", value: "default" });
  expect(lstatSync(agent).mode & 0o777).toBe(0o775);
  expect(f.run(join(f.home, "wrong"), "", false, f.home, f.home, agent).reply.value).toBe("custom");
  chmodSync(agent, 0o755);
  expect(f.run(agent, `PI_CODING_AGENT_DIR=${agent}\n`, false, f.home, f.home, agent).reply.value).toBe("default");
});

it.each(["\u009b", "\u061c", "\u202e"])("does not report a display-spoofing configured agent path %j", control => {
  const f = fixture(), agent = join(f.home, `${control}agent`); mkdirSync(agent, { mode: 0o700 }); chmodSync(agent, 0o775);
  expect(f.run(agent, "", false, f.home, f.home, agent).reply)
    .toEqual({ version: 1, kind: "agent-directory", error: "agent-directory-probe-failed" });
  expect(lstatSync(agent).mode & 0o777).toBe(0o775);
});

it.each([true, false])("refuses a symlinked configured agent directory with exec override present=%s", hasOverride => {
  const f = fixture(), target = join(f.home, "other"), agent = join(f.home, "custom-agent");
  mkdirSync(target, { mode: 0o700 }); chmodSync(target, 0o775); symlinkSync(target, agent);
  expect(f.run(hasOverride ? agent : undefined, "", false, f.home, f.home, agent).reply).toEqual({ version: 1, kind: "agent-directory", error: "unsafe-destination",
    details: { path: agent, mode: lstatSync(agent).mode & 0o7777, uid: process.getuid!(), problem: "symlink" } });
  expect(lstatSync(target).mode & 0o777).toBe(0o775);
});

it.each([0o720, 0o702])("refuses a writable parent with mode %i and no exec override", mode => {
  const f = fixture(), parent = join(f.home, "private"), agent = join(parent, "custom-agent");
  mkdirSync(agent, { recursive: true, mode: 0o700 }); chmodSync(parent, mode);
  expect(f.run(undefined, "", false, f.home, f.home, agent).reply)
    .toEqual({ version: 1, kind: "agent-directory", error: "destination-permissions-unsafe", path: parent });
});

it("names a foreign owner of the configured agent root", () => {
  const f = fixture(), agent = join(f.home, "custom-agent"), uid = process.getuid!() + 1; mkdirSync(agent, { mode: 0o700 }); chmodSync(agent, 0o775);
  const prelude = `const pfs=require('node:fs'), original=pfs.lstatSync; pfs.lstatSync=(file,...args)=>{const stat=original(file,...args);if(file===${JSON.stringify(agent)})Object.defineProperty(stat,'uid',{value:${uid}});return stat;};\n`;
  expect(f.run(agent, "", false, f.home, f.home, agent, prelude).reply).toEqual({ version: 1, kind: "agent-directory", error: "unsafe-destination",
    details: { path: agent, mode: 0o775, uid, problem: "owner" } });
  expect(lstatSync(agent).mode & 0o777).toBe(0o775);
});

it("verifies destination sign-in by metadata without reading credential contents", () => {
  const f = fixture(), agentDir = join(f.home, "agent"), globalRoot = join(f.home, "state"), prefix = join(f.home, "prefix");
  for (const dir of [agentDir, join(globalRoot, "roam"), join(prefix, "bin")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const machineId = "00000000-0000-4000-8000-000000000002", auth = join(agentDir, "auth.json"), audit = join(f.root, "auth-read");
  writeFileSync(join(globalRoot, "roam", "machine.json"), JSON.stringify({ machineId }), { mode: 0o600 });
  writeFileSync(auth, "contents must not be inspected", { mode: 0o600 });
  const hook = join(f.root, "guard.mjs");
  writeFileSync(hook, `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
for(const key of ['openSync','readFileSync']){const original=fs[key];fs[key]=function(file,...args){if(file===${JSON.stringify(auth)}){fs.writeFileSync(${JSON.stringify(audit)},'read');throw new Error('auth-read-forbidden');}return original(file,...args);};}syncBuiltinESMExports();`);
  const run = () => {
    const request = { action: "verify", operationId: "metadata-only", machineId, home: f.home, agentDir, globalRoot, npmPrefix: prefix,
      unitDir: join(f.home, ".config/systemd/user"), cli: join(prefix, "lib/package/dist/roam/cli.mjs"), pi: join(prefix, "bin/pi"),
      providers: [], files: [], maximum: 1024 * 1024, chunkBytes: 1024 };
    const child = spawnSync(process.execPath, ["--import", hook, "--input-type=module", "-e", getProvisionRemoteScript()], {
      input: JSON.stringify(request), cwd: f.home, env: { ...process.env, HOME: f.home }, encoding: "utf8", timeout: 3000,
    });
    expect(child.status).toBe(0); return JSON.parse(child.stdout);
  };
  expect(run()).toMatchObject({ value: { piSignedIn: true } }); expect(existsSync(audit)).toBe(false);
  for (const mode of [0o400, 0o000, 0o644, 0o1600]) {
    chmodSync(auth, mode);
    expect(run()).toMatchObject({ value: { piSignedIn: false, privateModes: false } }); expect(existsSync(audit)).toBe(false);
  }
});
