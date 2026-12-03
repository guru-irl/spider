import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { PolyglotExecutor, type ExecResult } from "../executor";
import type { RuntimeMap } from "../runtime";

const runtimes: RuntimeMap = {
  shell: "/bin/sh",
  javascript: null,
  typescript: null,
  python: null,
  ruby: null,
  go: null,
  rust: null,
  php: null,
  perl: null,
  r: null,
  elixir: null,
  csharp: null,
};

// Keep the fixture alive while stop assertions run. Only the escaped child
// can write to stdout after the root exits.
const detachedChild = String.raw`
use POSIX qw(setsid);
my $first = fork();
die $! unless defined $first;
if ($first) {
  waitpid($first, 0);
  print "before exit\n";
  sleep 30 if $ARGV[0] eq "keep-root";
  exit 0;
}
setsid() >= 0 or die $!;
my $parent = $$;
my $second = fork();
die $! unless defined $second;
exit 0 if $second;
while (getppid() == $parent) { select undef, undef, undef, 0.01; }
$SIG{USR1} = sub { print "after exit\n"; exit 0; };
`;

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function until<T>(probe: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 10_000;
  do {
    const result = probe();
    if (result !== undefined) return result;
    await delay(25);
  } while (Date.now() < deadline);
  throw new Error("Process did not reach the expected state");
}

function fixture(mode: "group" | "cap" | "timeout-tree" | "keep-root" | "exit-root") {
  const root = mkdtempSync(join(tmpdir(), "exec-tree-"));
  const pidFile = join(root, "child.pids");
  const readPids = () => {
    try {
      const values = readFileSync(pidFile, "utf-8").trim().split(" ").map(Number);
      if (values.some((pid) => !Number.isSafeInteger(pid) || pid <= 1)) throw new Error("Invalid fixture PID");
      return values;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  };
  const abort = new AbortController();
  let pending: Promise<ExecResult> | undefined;
  onTestFinished(async () => {
    try {
      abort.abort();
      const pids = readPids() ?? [];
      for (const pid of pids) {
        try { process.kill(pid, "SIGKILL"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
      await Promise.all(pids.map(waitUntilDead));
    } finally {
      try { await pending; }
      finally { rmSync(root, { recursive: true, force: true }); }
    }
  });
  const inTimeout = mode === "timeout-tree";
  const separateGroup = mode === "group" || mode === "cap";
  const prepare = inTimeout ? `
my $grandchild = fork();
die $! unless defined $grandchild;
unless ($grandchild) { sleep 30; exit 0; }
@pids = ($grandchild, $$, getppid());
` : separateGroup ? "setpgrp(0, 0) or die $!;" : detachedChild;
  writeFileSync(join(root, "exec-tree-fixture.pl"), `
$| = 1;
my @pids;
${prepare}
@pids = ($$) unless @pids;
open my $pid, '>', 'child.pids.new' or die $!;
print {$pid} join(' ', @pids), "\\n";
close $pid or die $!;
rename 'child.pids.new', 'child.pids' or die $!;
${mode === "cap" ? 'print "x" x 4096;' : ""}
sleep 30;
`);
  const command = `/usr/bin/perl ./exec-tree-fixture.pl ${mode}`;
  const code = inTimeout ? `/usr/bin/timeout 45 ${command} & wait`
    : separateGroup ? `${command} & wait` : `exec ${command}`;
  let markExited!: () => void;
  const exited = new Promise<void>((resolve) => { markExited = resolve; });
  return {
    run: (opts: { timeout?: number; background?: boolean } = {}) => {
      const executor = new PolyglotExecutor({
        projectRoot: root,
        runtimes,
        hardCapBytes: 1024,
        spawn: ((...args: Parameters<typeof spawn>) => {
          const proc = spawn(...args);
          proc.once("exit", () => markExited());
          return proc;
        }) as typeof spawn,
      });
      return pending = executor.execute({ language: "shell", code, ...opts, signal: abort.signal });
    },
    stop: () => abort.abort(),
    ready: () => until(readPids),
    exited,
  };
}

const waitUntilDead = (pid: number) => until(() => !isAlive(pid) ? true : undefined);

// POSIX process groups and setsid have no Windows equivalent in this fixture.
describe.skipIf(process.platform === "win32")("exec process tree", () => {
  it.each([false, true])("abort kills a child in another process group (background: %s)", async (background) => {
    const child = fixture("group");
    const result = child.run({ background });
    const [pid] = await child.ready();
    child.stop();
    expect(await result).toMatchObject({ outcome: "aborted" });
    await waitUntilDead(pid);
  });

  it("abort leaves an unrelated process running", async () => {
    const unrelated = spawn("/usr/bin/perl", ["-e", "sleep 30", "exec-tree-unrelated"], {
      detached: true,
      stdio: "ignore",
    });
    const closed = new Promise<void>((resolve) => { unrelated.once("close", () => resolve()); });
    onTestFinished(async () => {
      unrelated.kill("SIGKILL");
      await closed;
    });
    await once(unrelated, "spawn");

    const child = fixture("group");
    const result = child.run();
    const [pid] = await child.ready();
    child.stop();
    expect(await result).toMatchObject({ outcome: "aborted" });
    await waitUntilDead(pid);

    const ps = existsSync("/bin/ps") ? "/bin/ps" : "/usr/bin/ps";
    const state = spawnSync(ps, ["-o", "stat=", "-p", String(unrelated.pid)], { encoding: "utf-8" });
    expect(state.stdout?.trim()).toMatch(/^[^TtZ]/);
  });

  it("abort kills timeout's command and its grandchild", async () => {
    const child = fixture("timeout-tree");
    const result = child.run();
    const pids = await child.ready();
    expect(pids).toHaveLength(3);
    child.stop();
    expect(await result).toMatchObject({ outcome: "aborted" });
    await Promise.all(pids.map(waitUntilDead));
  });

  it("timeout kills a child in another process group", async () => {
    const child = fixture("group");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const result = child.run({ timeout: 1_000 });
    const [pid] = await child.ready();
    vi.advanceTimersByTime(1_000);
    vi.useRealTimers();
    expect(await result).toMatchObject({ timedOut: true, signal: "SIGKILL" });
    await waitUntilDead(pid);
  });

  it("the byte cap kills a child in another process group", async () => {
    const child = fixture("cap");
    const result = child.run();
    const [pid] = await child.ready();
    const settled = await result;
    expect(settled).toMatchObject({ outcome: "signal", signal: "SIGKILL" });
    expect(settled.stderr).toContain("output capped");
    await waitUntilDead(pid);
  });

  it.each(["keep-root", "exit-root"] as const)("abort releases output held by an escaped process (%s)", async (mode) => {
    const child = fixture(mode);
    const result = child.run();
    const [pid] = await child.ready();
    if (mode === "exit-root") await child.exited;
    child.stop();
    const settled = await result;
    expect(settled.outcome).toBe("aborted");
    expect(settled.stderr).toContain("[stopped waiting for output after 1 s — a process the command started may still be running and holding it open]");
    expect(isAlive(pid)).toBe(true);
  });

  it("a normal exit still waits for output from a child that outlives it", async () => {
    const child = fixture("exit-root");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const result = child.run();
    const [pid] = await child.ready();
    await child.exited;
    await vi.advanceTimersByTimeAsync(5_000);
    process.kill(pid, "SIGUSR1");
    expect(await result).toMatchObject({ outcome: "exited", exitCode: 0, stdout: "before exit\nafter exit\n", stderr: "" });
  });
});
