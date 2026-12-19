import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { testScratchPath } from "./testutil.js";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const polluterScript = path.join(packageRoot, "skills/systematic-debugging/find-polluter.sh");
const renderScript = path.join(packageRoot, "skills/writing-skills/render-graphs.js");
const brainstormScripts = process.env.SUPERPOWERS_TEST_SCRIPTS_ROOT ?? path.join(packageRoot, "skills/brainstorming/scripts");
const roots: string[] = [];
let sequence = 0;

function freshRoot(label: string): string {
  const root = testScratchPath(`skill-scripts-${label}-${process.pid}-${sequence++}`);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  expect(spawnSync("git", ["init", "-q"], { cwd: root }).status).toBe(0);
  roots.push(root);
  return root;
}

function stopSession(session: string, stopScript = path.join(brainstormScripts, "stop-server.sh")): string | undefined {
  const state = path.join(session, "state");
  const rawPid = fs.readFileSync(path.join(state, "server.pid"), "utf8").trim();
  // Capture identity before stop-server.sh can remove its metadata.
  const idFile = path.join(state, "server-instance-id");
  const id = fs.existsSync(idFile) ? fs.readFileSync(idFile, "utf8").trim() : "";
  const result = spawnSync("bash", [stopScript, session], { encoding: "utf8", timeout: 15000 });
  if (!result.error && result.status === 0) return;

  const pid = Number(rawPid);
  const pgid = Number(spawnSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).stdout?.trim());
  if (/^\d+$/.test(rawPid) && Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid && pid !== pgid
    && Number.isSafeInteger(pgid) && pgid > 0 && /^[A-Za-z0-9_-]{32,64}$/.test(id)) {
    const command = spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" });
    if (command.status === 0 && command.stdout.trim().split(/\s+/).includes(`--brainstorm-server-id=${id}`)) {
      try {
        process.kill(pid, 0);
        process.kill(pid, "SIGKILL");
      } catch { /* already stopped */ }
    }
  }
  return `Failed to stop brainstorm server: ${result.error ?? ""} ${result.stdout} ${result.stderr}`;
}

afterEach(() => {
  const stopErrors: string[] = [];
  for (const root of roots.splice(0)) {
    for (const parent of [path.join(root, ".spider/scratch/superpowers/brainstorm"), path.join(root, ".superpowers/brainstorm")]) {
      if (fs.existsSync(parent)) {
        for (const name of fs.readdirSync(parent)) {
          const session = path.join(parent, name);
          if (fs.existsSync(path.join(session, "state/server.pid"))) {
            const error = stopSession(session);
            if (error) stopErrors.push(error);
          }
        }
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
  if (stopErrors.length) throw new Error(stopErrors.join("\n"));
});

function polluterRun(pattern: string, npmScript: string | null = "#!/usr/bin/env bash\ntouch pollution.marker\n", npmMode = 0o755, preExistingPollution = false, packageJson: object | null = { scripts: { test: "fixture-runner" } }) {
  const project = freshRoot("polluter");
  fs.mkdirSync(path.join(project, "src/feature"), { recursive: true });
  fs.mkdirSync(path.join(project, "bin"), { recursive: true });
  fs.writeFileSync(path.join(project, "src/top.test.ts"), "test('top')\n");
  fs.writeFileSync(path.join(project, "src/feature/nested.test.ts"), "test('nested')\n");
  if (packageJson !== null) fs.writeFileSync(path.join(project, "package.json"), JSON.stringify(packageJson));
  fs.symlinkSync(process.execPath, path.join(project, "bin/node"));
  for (const command of ["bash", "find", "sort", "wc", "tr", "touch", "ls"]) {
    const executable = spawnSync("bash", ["-c", 'command -v "$1"', "fixture", command], { encoding: "utf8" });
    expect(executable.status).toBe(0);
    fs.symlinkSync(executable.stdout.trim(), path.join(project, "bin", command));
  }
  if (npmScript !== null) {
    const npmStub = path.join(project, "bin/npm");
    fs.writeFileSync(npmStub, npmScript);
    fs.chmodSync(npmStub, npmMode);
  }
  if (preExistingPollution) fs.writeFileSync(path.join(project, "pollution.marker"), "existing\n");

  const result = spawnSync("bash", [polluterScript, "pollution.marker", pattern], {
    cwd: project,
    encoding: "utf8",
    env: { ...process.env, PATH: path.join(project, "bin") },
  });
  const ranTests = path.join(project, "ran-tests");
  return { ...result, ranTests: fs.existsSync(ranTests) ? fs.readFileSync(ranTests, "utf8").trim().split("\n") : [] };
}

describe("systematic-debugging find-polluter", () => {
  it.each([
    ["package.json is missing", null],
    ["the test script is missing", { scripts: { build: "fixture-build" } }],
  ] as const)("is inconclusive when %s", (_label, packageJson) => {
    const result = polluterRun("src/**/*.test.ts", "#!/usr/bin/env bash\nprintf '%s\\n' \"$2\" >> ran-tests\n", 0o755, false, packageJson);
    expect(result.status, String(result.stdout)).toBe(2);
    expect(result.stdout).toMatch(/^Inconclusive: no npm test script$/m);
    expect(result.ranTests).toEqual([]);
    expect(result.stdout).not.toContain("all tests clean");
  });

  it("is inconclusive when npm reports a missing script despite the preflight", () => {
    const result = polluterRun("src/**/*.test.ts", '#!/usr/bin/env bash\nprintf \'npm error Missing script: "test"\\n\' >&2\nexit 1\n');
    expect(result.status, String(result.stdout)).toBe(2);
    expect(result.stdout).toMatch(/^Inconclusive: no npm test script$/m);
    expect(result.stdout).not.toContain("all tests clean");
  });

  it.each([{ args: [] }, { args: ["pollution.marker"] }, { args: ["pollution.marker", "src/**/*.test.ts", "extra"] }])("uses exit 64 for invalid arguments $args", ({ args }) => {
    const result = spawnSync("bash", [polluterScript, ...args], { encoding: "utf8" });
    expect(result.status).toBe(64);
    expect(result.stdout).toContain("Usage:");
  });

  it("matches nested and top-level tests for a **/ pattern", () => {
    const result = polluterRun("src/**/*.test.ts");
    expect(result.stdout).toContain("Found 2 test files");
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/^Found polluter: .*\.test\.ts$/m);
  });

  it("accepts a leading ./ on the pattern", () => {
    const result = polluterRun("./src/**/*.test.ts");
    expect(result.stdout).toContain("Found 2 test files");
  });

  it("is inconclusive when no tests match instead of reporting success", () => {
    const result = polluterRun("nomatch/**/*.test.ts");
    expect(result.status).toBe(2);
    expect(result.stdout).toContain("Found 0 test files");
    expect(result.stdout).toMatch(/^Inconclusive: no tests matched/m);
    expect(result.stdout).not.toContain("all tests clean");
  });

  it.each([
    ["is missing", null, 0o755],
    ["cannot execute", "#!/usr/bin/env bash\nexit 0\n", 0o644],
    ["has a missing interpreter", "#!/nonexistent-find-polluter-interpreter\n", 0o755],
  ] as const)("is inconclusive when the test command %s", (_label, npmScript, npmMode) => {
    const result = polluterRun("src/**/*.test.ts", npmScript, npmMode);
    expect(result.status, String(result.stdout)).toBe(2);
    expect(result.stdout).toMatch(/^Inconclusive: test command could not run/m);
    expect(result.stdout).not.toContain("all tests clean");
  });

  it.each([0, 1])("reports clean only after running every matched test (test exit %s)", (testExit) => {
    const result = polluterRun("src/**/*.test.ts", `#!/usr/bin/env bash\nprintf '%s\\n' "$2" >> ran-tests\nexit ${testExit}\n`);
    expect(result.status).toBe(0);
    expect(result.ranTests).toEqual(["./src/feature/nested.test.ts", "./src/top.test.ts"]);
    expect(result.stdout).toMatch(/^No polluter found - all tests clean!$/m);
  });

  it("still finds pollution when the test itself fails", () => {
    const result = polluterRun("src/**/*.test.ts", "#!/usr/bin/env bash\ntouch pollution.marker\nexit 1\n");
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/^Found polluter: .*\.test\.ts$/m);
    expect(result.stdout).not.toContain("all tests clean");
  });

  it("is inconclusive when existing pollution causes every test to be skipped", () => {
    const result = polluterRun("src/**/*.test.ts", "#!/usr/bin/env bash\nprintf '%s\\n' \"$2\" >> ran-tests\n", 0o755, true);
    expect(result.status).toBe(2);
    expect(result.ranTests).toEqual([]);
    expect(result.stdout).toMatch(/^Inconclusive: no tests ran/m);
    expect(result.stdout).not.toContain("all tests clean");
  });
});

function renderFixture(): string {
  const root = freshRoot("render");
  const fixture = path.join(root, "fixture-skill");
  fs.mkdirSync(fixture, { recursive: true });
  fs.writeFileSync(path.join(fixture, "SKILL.md"), `---\nname: fixture-skill\n---\n\n# Fixture\n\n\`\`\`dot\ndigraph fixture_graph {\n  start -> end;\n}\n\`\`\`\n`);
  return fixture;
}

describe("brainstorming companion scripts", () => {
  it.each(["", "garbage", "0", "-1", String(process.pid),
    spawnSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).stdout.trim(),
    "999999999999999999999999999999"])("never signals unsafe PID file %j when stop fails", (contents) => {
    const project = freshRoot("unsafe-pid");
    const session = path.join(project, "session");
    fs.mkdirSync(path.join(session, "state"), { recursive: true });
    fs.writeFileSync(path.join(session, "state/server.pid"), contents);
    const failingStop = path.join(project, "failed-stop.sh");
    fs.writeFileSync(failingStop, "exit 1\n");
    // Invalid signals are hazardous, so intercept only the signal boundary.
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    try {
      expect(stopSession(session, failingStop)).toContain("Failed to stop");
      expect(kill).not.toHaveBeenCalled();
    } finally { kill.mockRestore(); }
  });

  it("does not signal a PID after a successful stop", () => {
    const project = freshRoot("successful-stop");
    const session = path.join(project, "session");
    fs.mkdirSync(path.join(session, "state"), { recursive: true });
    fs.writeFileSync(path.join(session, "state/server.pid"), "999999");
    const successfulStop = path.join(project, "successful-stop.sh");
    fs.writeFileSync(successfulStop, "exit 0\n");
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    try {
      expect(stopSession(session, successfulStop)).toBeUndefined();
      expect(kill).not.toHaveBeenCalled();
    } finally { kill.mockRestore(); }
  });

  it.each([true, false])("only force-kills an identified live fixture after stop fails (identified=%s)", async (identified) => {
    const project = freshRoot("failed-live-stop");
    const session = path.join(project, "session");
    const state = path.join(session, "state");
    fs.mkdirSync(state, { recursive: true });
    const id = "fixture_server_instance_1234567890";
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", `--brainstorm-server-id=${identified ? id : "other_instance"}`], { stdio: "ignore" });
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    fs.writeFileSync(path.join(state, "server.pid"), String(child.pid));
    fs.writeFileSync(path.join(state, "server-instance-id"), id);
    const failingStop = path.join(project, "failed-stop.sh");
    fs.writeFileSync(failingStop, "exit 1\n");
    const kill = vi.spyOn(process, "kill");
    try {
      expect(stopSession(session, failingStop)).toContain("Failed to stop");
      if (identified) {
        await exited;
        expect(child.signalCode).toBe("SIGKILL");
      } else {
        expect(kill).not.toHaveBeenCalled();
        expect(() => process.kill(child.pid!, 0)).not.toThrow();
      }
    } finally {
      kill.mockRestore();
      child.kill("SIGKILL");
      await exited;
    }
  });

  it("prints usage to stderr and exits 1 for an unknown argument", () => {
    const project = freshRoot("unknown-arg");
    const result = spawnSync("bash", [path.join(brainstormScripts, "start-server.sh"), "--unknown"], {
      cwd: project, encoding: "utf8", timeout: 1200,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).error).toContain("Unknown argument");
    expect(result.stdout).not.toContain("Usage:");
    expect(result.stderr).toContain("Usage: start-server.sh");
  });

  it("rejects every value flag without its value instead of looping", () => {
    const project = freshRoot("args");
    for (const flag of ["--port", "--host", "--project-dir", "--url-host", "--idle-timeout-minutes"]) {
      for (const suffix of [[], ["--open"], [""]]) {
        const result = spawnSync("bash", [path.join(brainstormScripts, "start-server.sh"), flag, ...suffix], {
          cwd: project, encoding: "utf8", timeout: 1200,
        });
        expect(result.error, flag).toBeUndefined();
        expect(result.status, flag).toBe(1);
        expect(JSON.parse(result.stdout).error, flag).toContain(`${flag} requires a value`);
        expect(result.stderr, flag).toContain("Usage: start-server.sh");
      }
    }
  });

  it("uses the explicitly requested port and records it for a durable session", async () => {
    const project = freshRoot("chosen-port");
    const freePort = await new Promise<number>((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        server.close((error) => error ? reject(error) : resolve(typeof address === "object" && address ? address.port : 0));
      });
    });
    const result = spawnSync("bash", [path.join(brainstormScripts, "start-server.sh"), "--project-dir", project, "--port", String(freePort)], {
      cwd: project, encoding: "utf8", timeout: 15000,
      env: { ...process.env, BRAINSTORM_PORT: "" },
    });
    expect(result.status, `${result.stdout} ${result.stderr}`).toBe(0);
    const info = JSON.parse(result.stdout.trim());
    expect(info.port).toBe(freePort);
    expect(fs.readFileSync(path.join(project, ".superpowers/brainstorm/.last-port"), "utf8").trim()).toBe(String(freePort));
  });

  it("removes a scratch session stopped through a relative path", async () => {
    const { project, session } = await startSession(false);
    const relative = path.relative(project, session);
    const result = spawnSync("bash", [path.join(brainstormScripts, "stop-server.sh"), relative], {
      cwd: project, encoding: "utf8", timeout: 15000,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).status).toBe("stopped");
    expect(fs.existsSync(session)).toBe(false);
  });

  it("returns not_running for missing sessions and ignores CDPATH when stopping", async () => {
    const { project, session } = await startSession(false);
    const decoyRoot = path.join(project, "decoy");
    const decoyState = path.join(decoyRoot, path.relative(project, session), "state");
    fs.mkdirSync(decoyState, { recursive: true });
    fs.writeFileSync(path.join(decoyState, "server.pid"), "999999\n");
    const result = spawnSync("bash", [path.join(brainstormScripts, "stop-server.sh"), path.relative(project, session)], {
      cwd: project, encoding: "utf8", env: { ...process.env, CDPATH: decoyRoot },
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).status).toBe("stopped");
    expect(fs.existsSync(session)).toBe(false);
    expect(fs.readFileSync(path.join(decoyState, "server.pid"), "utf8")).toBe("999999\n");
    const again = spawnSync("bash", [path.join(brainstormScripts, "stop-server.sh"), session], { cwd: project, encoding: "utf8" });
    expect(again.status).toBe(0);
    expect(JSON.parse(again.stdout).status).toBe("not_running");
  });

  it("creates a 0600 session-key log with the documented Pi launch recipe", async () => {
    const project = freshRoot("recipe");
    const guide = fs.readFileSync(path.join(packageRoot, "skills/brainstorming/visual-companion.md"), "utf8");
    const recipe = guide.split("**Launching from Pi:**")[1]?.split("```bash")[1]?.split("```")[0] ?? "";
    const command = recipe.replaceAll("<id>", "recipe-fixture")
      .replaceAll("<skill-dir>", path.join(packageRoot, "skills/brainstorming"))
      .replaceAll(" --open", "");
    const nested = path.join(project, "nested");
    fs.mkdirSync(nested);
    const result = spawnSync("bash", ["-c", `umask 022; ${command}`], {
      cwd: nested, encoding: "utf8", timeout: 15000,
      env: { ...process.env, BRAINSTORM_PORT: "0" },
    });
    expect(result.status, `${result.stdout} ${result.stderr}`).toBe(0);
    const log = path.join(project, ".spider/scratch/superpowers/brainstorm/recipe-fixture/server.log");
    let output = "";
    for (let attempt = 0; attempt < 150; attempt++) {
      if (fs.existsSync(log)) output = fs.readFileSync(log, "utf8");
      if (output.includes('"type":"server-started"') || output.includes('"error"')) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(output).toContain('"type":"server-started"');
    expect(fs.statSync(log).mode & 0o777).toBe(0o600);
  });

  it("rejects Pi launch outside a git repository without creating a root scratch path", () => {
    const project = freshRoot("non-git");
    const dir = path.join(project, "outside");
    fs.mkdirSync(dir);
    const guide = fs.readFileSync(path.join(packageRoot, "skills/brainstorming/visual-companion.md"), "utf8");
    const recipe = guide.split("**Launching from Pi:")[1]?.split("```bash")[1]?.split("```")[0] ?? "";
    const command = recipe.replaceAll("<id>", "non-git-fixture")
      .replaceAll("<skill-dir>", path.join(packageRoot, "skills/brainstorming"))
      .replaceAll(" --open", "");
    const result = spawnSync("bash", ["-c", command], {
      cwd: dir, encoding: "utf8", timeout: 15000,
      env: { ...process.env, GIT_CEILING_DIRECTORIES: project },
    });
    expect(result.status).not.toBe(0);
    expect(fs.existsSync(path.join(project, ".spider/scratch/superpowers/brainstorm/non-git-fixture"))).toBe(false);
  });

  it("documents an owner-only Pi launch log and a consistent URL lookup", () => {
    const guide = fs.readFileSync(path.join(packageRoot, "skills/brainstorming/visual-companion.md"), "utf8");
    const recipe = guide.split("**Launching from Pi:**")[1]?.split("```bash")[1]?.split("```")[0] ?? "";
    expect(recipe).toMatch(/umask 077/);
    expect(recipe).toMatch(/<skill-dir>\/scripts\/start-server\.sh/);
    expect(recipe).toMatch(/git rev-parse --show-toplevel/);
    expect(guide).toMatch(/<project-root>\/\.spider\/scratch\/superpowers\/brainstorm\/<id>\/server\.log[^\n]*url/);
  });

  async function startSession(durable: boolean) {
    const project = freshRoot("brainstorm");
    const args = [path.join(brainstormScripts, "start-server.sh"), "--port", "0"];
    if (durable) args.push("--project-dir", ".");
    const result = spawnSync("bash", ["-c", 'umask 022; exec bash "$@"', "fixture", ...args], {
      cwd: project,
      encoding: "utf8",
      timeout: 15000,
      env: { ...process.env, BRAINSTORM_PORT: "" },
    });
    expect(result.status, `${result.stdout} ${result.stderr}`).toBe(0);
    const info = JSON.parse(result.stdout.trim());
    const state = info.state_dir as string;
    const session = path.dirname(state);
    expect(info.type).toBe("server-started");
    expect(info.port).toBeGreaterThan(0);
    expect(info.port).toBeLessThan(65536);
    expect(info.url).toContain(`:${info.port}/?key=`);
    expect(info.screen_dir).toBe(path.join(session, "content"));
    expect(JSON.parse(fs.readFileSync(path.join(state, "server-info"), "utf8"))).toEqual(info);
    expect(fs.readFileSync(path.join(state, "server.log"), "utf8")).toContain('"type":"server-started"');
    expect(fs.statSync(path.join(state, "server.log")).mode & 0o777).toBe(0o600);
    const response = await fetch(info.url);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Brainstorm Companion");
    return { project, session, state, info, response };
  }

  it("starts in project scratch, serves HTTP and stops without leaving session files", async () => {
    const { project, session, state, info, response } = await startSession(false);
    const fragment = '<p>Keep $& and $$ literal</p>';
    fs.writeFileSync(path.join(info.screen_dir, "literal.html"), fragment);
    const cookie = response.headers.get("set-cookie")!.split(";")[0];
    const screen = await fetch(new URL("/", info.url), { headers: { cookie } });
    expect(screen.status).toBe(200);
    expect(await screen.text()).toContain(fragment);

    const pid = Number(fs.readFileSync(path.join(state, "server.pid"), "utf8"));
    expect(session.startsWith(path.join(project, ".spider/scratch/superpowers/brainstorm") + path.sep)).toBe(true);
    const stopped = spawnSync("bash", [path.join(brainstormScripts, "stop-server.sh"), session], { encoding: "utf8" });
    expect(stopped.status, stopped.stdout + stopped.stderr).toBe(0);
    expect(JSON.parse(stopped.stdout).status).toBe("stopped");
    expect(() => process.kill(pid, 0)).toThrow();
    expect(fs.existsSync(session)).toBe(false);
  });

  it("preserves durable project mockups while stopping the server", async () => {
    const { project, session, state } = await startSession(true);
    const pid = Number(fs.readFileSync(path.join(state, "server.pid"), "utf8"));
    expect(session.startsWith(path.join(project, ".superpowers/brainstorm") + path.sep)).toBe(true);
    const mockup = path.join(session, "content/example.html");
    fs.writeFileSync(mockup, "<h1>Saved mockup</h1>");
    const stopped = spawnSync("bash", [path.join(brainstormScripts, "stop-server.sh"), session], { encoding: "utf8" });
    expect(stopped.status, stopped.stdout + stopped.stderr).toBe(0);
    expect(JSON.parse(stopped.stdout).status).toBe("stopped");
    expect(() => process.kill(pid, 0)).toThrow();
    expect(fs.existsSync(path.join(state, "server.pid"))).toBe(false);
    expect(fs.readFileSync(mockup, "utf8")).toContain("Saved mockup");
    expect(JSON.parse(fs.readFileSync(path.join(state, "server-stopped"), "utf8")).reason).toBe("stop-server.sh");
  });
});

describe("writing-skills render-graphs", () => {
  it("runs as ESM and reports missing Graphviz clearly", () => {
    const fixture = renderFixture();
    const emptyPath = path.join(path.dirname(fixture), "empty-path");
    fs.mkdirSync(emptyPath);
    const result = spawnSync(process.execPath, [renderScript, fixture], {
      encoding: "utf8",
      env: { ...process.env, PATH: emptyPath },
    });
    const output = `${result.stdout}${result.stderr}`;
    expect(result.status).not.toBe(0);
    expect(output).toContain("Error: graphviz (dot) not found.");
    expect(output).not.toContain("ReferenceError: require is not defined");
  });

  it.each([false, true])("reports a failed render with CRLF input (combine=%s)", combine => {
    const fixture = renderFixture();
    const skill = path.join(fixture, "SKILL.md");
    fs.writeFileSync(skill, fs.readFileSync(skill, "utf8").replaceAll("\n", "\r\n"));
    const bin = path.dirname(fixture);
    fs.writeFileSync(path.join(bin, "dot"), '#!/bin/sh\n[ "$1" = "-V" ]\n', { mode: 0o755 });
    const result = spawnSync(process.execPath, [renderScript, fixture, ...(combine ? ["--combine"] : [])], {
      encoding: "utf8", env: { ...process.env, PATH: bin },
    });
    expect(result.stdout).toContain("Found 1 diagram");
    expect(result.stderr).toContain("Error running dot:");
    expect(result.status).toBe(1);
  });

  it("renders a discovered diagram to SVG", () => {
    const fixture = renderFixture();
    const root = path.dirname(fixture);
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    const dot = path.join(bin, "dot");
    fs.writeFileSync(dot, `#!/bin/sh
printf '%s\\n' "$*" >> "$DOT_LOG"
if [ "$1" = '-V' ]; then exit 0; fi
if [ "$1" != '-Tsvg' ]; then exit 2; fi
cat > "$DOT_INPUT"
printf '<svg id="fixture-graph"/>\\n'
`);
    fs.chmodSync(dot, 0o755);
    const log = path.join(root, "dot-args");
    const input = path.join(root, "dot-input");
    const result = spawnSync(process.execPath, [renderScript, fixture], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, DOT_LOG: log, DOT_INPUT: input },
    });
    const output = `${result.stdout}${result.stderr}`;
    expect(result.status, output).toBe(0);
    expect(output).toContain("Found 1 diagram(s)");
    expect(output).toContain("Rendered: fixture_graph.svg");
    expect(fs.readFileSync(log, "utf8")).toBe("-V\n-Tsvg\n");
    expect(fs.readFileSync(input, "utf8")).toBe("digraph fixture_graph {\n  start -> end;\n}");
    expect(fs.readFileSync(path.join(fixture, "diagrams/fixture_graph.svg"), "utf8")).toBe('<svg id="fixture-graph"/>\n');
  });
});
