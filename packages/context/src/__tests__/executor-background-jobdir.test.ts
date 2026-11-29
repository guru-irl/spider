import { describe, it, expect, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, existsSync, readdirSync, readFileSync, writeFileSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { paths } from "@spider/db-core";
import { PolyglotExecutor } from "../executor";
import { detectRuntimes } from "../runtime";

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}
async function waitForFile(file: string): Promise<void> {
  const deadline = Date.now() + 8000;
  while (!existsSync(file) && Date.now() < deadline) await sleep(50);
  if (!existsSync(file)) throw new Error(`Background completion not observed: ${file}`);
}
function shellPath(file: string): string { return `'${file.replace(/'/g, "'\\''")}'`; }
function gatedCommand(gate: string, output: string): string {
  return `while [ ! -f ${shellPath(gate)} ]; do sleep 0.05; done; echo ${output}`;
}

/** Isolated fixture: its own git repo (so `paths.scratch` resolves scratch UNDER the
 *  fixture, never the real project's `.spider/scratch`, even though the fixture
 *  itself is created under the real project's scratch for tidy placement) plus its
 *  own scratch root. Removed wholesale in the caller's `finally` — this is test
 *  teardown, not a use of any executor "cleanup" API (there is none). */
function makeFixture(): { root: string; scratch: string } {
  const scratchRoot = paths.scratch("project", process.cwd());
  mkdirSync(scratchRoot, { recursive: true }); // M-f: paths.scratch is pure string joining — never creates anything
  const root = mkdtempSync(join(scratchRoot, ".bgjobdir-fixture-"));
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  execFileSync("git", ["config", "user.name", "test"], { cwd: root });
  const scratch = paths.scratch("project", root);
  return { root, scratch };
}

function ctxDirsWithLogs(scratch: string): string[] {
  if (!existsSync(scratch)) return [];
  return readdirSync(scratch)
    .filter((n) => n.startsWith(".ctx-"))
    .filter((n) => existsSync(join(scratch, n, "stdout.log")));
}

/** M-i: distinguishes an ABSENT `bg/` parent from a present-but-EMPTY one —
 *  the prior version returned `[]` for both, so `expect(bgDirs(...)).toEqual(before)`
 *  could never actually see "bg/ came into existence but stayed empty" as
 *  different from "bg/ never existed at all". `undefined` now means absent. */
function bgDirs(scratch: string): string[] | undefined {
  const bgRoot = join(scratch, "bg");
  if (!existsSync(bgRoot)) return undefined;
  return readdirSync(bgRoot);
}

describe("background job directory — stable, caller-owned home (never a throwaway .ctx-* sandbox)", () => {
  it.each([".spider", ".spider/scratch", ".spider/scratch/bg"])("does not write through a linked %s", async component => {
    const { root } = makeFixture();
    const destination = join(root, component);
    const target = join(root, "fixture-target");
    mkdirSync(dirname(destination), { recursive: true });
    mkdirSync(target);
    const sentinel = join(target, "sentinel");
    writeFileSync(sentinel, "original\n", { mode: 0o644 });
    const targetMode = statSync(target).mode;
    const fileMode = statSync(sentinel).mode;
    symlinkSync(target, destination, "dir");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const exec = new PolyglotExecutor({ projectRoot: root });
      const result = await exec.execute({ language: "shell", code: "echo done", background: true });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("done");
      expect(result.backgroundJob).toBeUndefined();
      expect.soft(readdirSync(target)).toEqual(["sentinel"]);
      expect.soft(statSync(target).mode).toBe(targetMode);
      expect.soft(statSync(sentinel).mode).toBe(fileMode);
      expect.soft(readFileSync(sentinel, "utf8")).toBe("original\n");
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("background"));
    } finally {
      warn.mockRestore();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("creates a private retained directory and private output files", async () => {
    const { root } = makeFixture();
    const previousUmask = process.umask(0), gate = join(root, "release");
    let receipt: string | undefined;
    try {
      const exec = new PolyglotExecutor({ projectRoot: () => root });
      const result = await exec.execute({ language: "shell", code: gatedCommand(gate, "done"), background: true, timeout: 100 });
      receipt = result.backgroundJob?.receipt;
      expect(result.backgrounded).toBe(true);
      expect(result.backgroundJob).toBeDefined();
      writeFileSync(gate, "release"); await waitForFile(receipt!);
      if (process.platform !== "win32") {
        expect(statSync(result.backgroundJob!.dir).mode & 0o777).toBe(0o700);
        expect(statSync(result.backgroundLogs!.stdout).mode & 0o777).toBe(0o600);
        expect(statSync(result.backgroundLogs!.stderr).mode & 0o777).toBe(0o600);
        expect(statSync(result.backgroundJob!.manifest).mode & 0o777).toBe(0o600);
        expect(statSync(result.backgroundJob!.receipt).mode & 0o777).toBe(0o600);
      }
      expect(readFileSync(result.backgroundLogs!.stdout, "utf8")).toContain("done");
    } finally {
      process.umask(previousUmask);
      writeFileSync(gate, "release"); if (receipt) await waitForFile(receipt);
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  it("a handed-off background job's logs live under <scratch>/bg/<id>, not .ctx-*", async () => {
    const { root, scratch } = makeFixture(); const gate = join(root, "release");
    let receipt: string | undefined;
    try {
      const before = ctxDirsWithLogs(scratch);
      const exec = new PolyglotExecutor({ projectRoot: () => root });
      const r = await exec.execute({
        language: "shell",
        code: gatedCommand(gate, "end"),
        background: true,
        timeout: 150,
      });
      receipt = r.backgroundJob?.receipt;

      expect(r.backgrounded).toBe(true);
      expect(r.backgroundJob).toBeTruthy();
      expect(r.backgroundJob!.dir).toContain(`${sep}bg${sep}`);
      expect(r.backgroundJob!.dir.startsWith(scratch)).toBe(true);
      expect(r.backgroundLogs!.stdout.startsWith(r.backgroundJob!.dir)).toBe(true);
      expect(r.backgroundLogs!.stderr.startsWith(r.backgroundJob!.dir)).toBe(true);
      // No new unowned .ctx-* sandbox gained a log file because of this run.
      expect(ctxDirsWithLogs(scratch)).toEqual(before);

      writeFileSync(gate, "release"); await waitForFile(receipt!);
    } finally {
      writeFileSync(gate, "release"); if (receipt) await waitForFile(receipt);
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 15_000);

  it("the job id is sortable/greppable: <UTC-compact>-<8hex>, matching backgroundJob.id", async () => {
    const { root, scratch } = makeFixture(); const gate = join(root, "release");
    let receipt: string | undefined;
    try {
      const exec = new PolyglotExecutor({ projectRoot: () => root });
      const r = await exec.execute({
        language: "shell", code: gatedCommand(gate, "end"), background: true, timeout: 100,
      });
      receipt = r.backgroundJob?.receipt;
      expect(r.backgroundJob!.id).toMatch(/^\d{8}T\d{6}Z-[0-9a-f]{8}$/);
      expect(r.backgroundJob!.dir.endsWith(r.backgroundJob!.id)).toBe(true);
      writeFileSync(gate, "release"); await waitForFile(receipt!);
      void scratch;
    } finally {
      writeFileSync(gate, "release"); if (receipt) await waitForFile(receipt);
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 15_000);

  it("a background job that finishes before the timeout leaves NO retained bg/ directory behind", async () => {
    const { root, scratch } = makeFixture();
    try {
      const exec = new PolyglotExecutor({ projectRoot: () => root });
      const r = await exec.execute({
        language: "shell", code: "echo quick", background: true, timeout: 5000,
      });
      expect(r.stdout).toContain("quick");
      expect(r.exitCode).toBe(0);
      expect(r.backgrounded).toBeFalsy();
      expect(r.backgroundJob).toBeUndefined();
      expect(r.backgroundLogs).toBeUndefined();
      // M-i: bg/ may harmlessly still exist as an empty parent (README), but must
      // never contain a retained job-id entry — `?? []` treats absent/empty alike,
      // which is exactly the guarantee this test is making (and now can actually see
      // the difference between "never existed" and "came into being but stayed empty").
      expect(bgDirs(scratch) ?? []).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 15_000);

  it("a background job with NO timeout at all also leaves no retained directory once it finishes", async () => {
    // Contract requirement: background:true with no timeout still waits/streams to
    // actual exit — it must NOT silently detach immediately, and since it was never
    // handed off, its job dir is cleaned exactly like the quick-finish case above.
    const { root, scratch } = makeFixture();
    try {
      const exec = new PolyglotExecutor({ projectRoot: () => root });
      const r = await exec.execute({
        language: "shell", code: "sleep 0.3; echo real-exit-code; exit 5", background: true,
      });
      expect(r.backgrounded).toBeFalsy();
      expect(r.exitCode).toBe(5);
      expect(r.stdout).toContain("real-exit-code");
      expect(bgDirs(scratch) ?? []).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 15_000);

  it("C1 regression: a quick-finishing shell command that leaves a LIVE DESCENDANT does not have its job directory deleted — the handle is retained, and the descendant's later output stays readable", async () => {
    const { root, scratch } = makeFixture(); const gate = join(root, "release"), done = join(root, "descendant-done");
    let spawned = false;
    try {
      const exec = new PolyglotExecutor({ projectRoot: () => root });
      // The visible shell (the thing `#spawn` waits on) exits almost instantly, but
      // it leaves a `&`-backgrounded subshell alive, writing to the SAME stdout fd
      // (no redirection) after the parent returns. The gate keeps that descendant
      // alive until the test releases it. No `timeout` at all: this exercises the CLOSE path
      // (supervisor already exited), not the timed-handoff path (which already
      // retains unconditionally).
      const r = await exec.execute({
        language: "shell",
        code: `(while [ ! -f ${shellPath(gate)} ]; do sleep 0.05; done; i=1; while [ $i -le 30 ]; do echo "DESC $i"; i=$((i+1)); done; : > ${shellPath(done)}) & echo PARENT_DONE`,
        background: true,
      });
      spawned = true;

      // The visible command really did finish (echoed PARENT_DONE, exit 0) — this
      // is NOT the timeout/handoff path.
      expect(r.stdout).toContain("PARENT_DONE");

      // The bug (C1): the job directory got rm -rf'd right here because the
      // supervisor itself had exited, discarding the still-writing descendant's
      // log along with it and returning backgroundJob:null — "leaking it
      // invisibly". The fix must retain both the directory and the handle.
      expect(r.backgroundJob).toBeTruthy();
      expect(existsSync(r.backgroundJob!.dir)).toBe(true);
      expect(existsSync(join(r.backgroundJob!.dir, "stdout.log"))).toBe(true);

      // Release the descendant only after the parent has returned. Its final
      // marker proves that the later output was written before fixture cleanup.
      writeFileSync(gate, "release"); await waitForFile(done);
      const finalLog = readFileSync(join(r.backgroundJob!.dir, "stdout.log"), "utf-8");
      expect(finalLog).toContain("DESC 30");
    } finally {
      writeFileSync(gate, "release"); if (spawned) await waitForFile(done);
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 20_000);

  it("retention: a handed-off job directory and an unrelated sibling directory both survive untouched (no automatic GC)", async () => {
    const { root, scratch } = makeFixture(); const gate = join(root, "release");
    let receipt: string | undefined;
    try {
      const bgRoot = join(scratch, "bg");
      const sibling = join(bgRoot, "user-baseline-not-ours");
      mkdirSync(sibling, { recursive: true });
      const exec = new PolyglotExecutor({ projectRoot: () => root });
      const r = await exec.execute({
        language: "shell", code: gatedCommand(gate, "end"), background: true, timeout: 150,
      });
      receipt = r.backgroundJob?.receipt;
      expect(r.backgrounded).toBe(true);
      expect(existsSync(r.backgroundJob!.dir)).toBe(true);
      expect(existsSync(sibling)).toBe(true);

      // Give the detached job time to actually finish, then confirm NOTHING removed
      // either directory automatically — there is no GC, no age reaper, no teardown.
      writeFileSync(gate, "release"); await waitForFile(receipt!);
      expect(existsSync(r.backgroundJob!.dir)).toBe(true);
      expect(existsSync(join(r.backgroundJob!.dir, "stdout.log"))).toBe(true);
      expect(existsSync(sibling)).toBe(true);
    } finally {
      writeFileSync(gate, "release"); if (receipt) await waitForFile(receipt);
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 15_000);

  it("I-3: a verified-finished command with retained descendants reports the REAL exit code plus a distinct `retained` flag — `backgrounded` is no longer overloaded as the retention signal", async () => {
    const { root, scratch } = makeFixture(); const gate = join(root, "release"), done = join(root, "descendant-done");
    let spawned = false;
    try {
      const exec = new PolyglotExecutor({ projectRoot: () => root });
      const r = await exec.execute({
        language: "shell",
        code: `(${gatedCommand(gate, "DESC_DONE")}; : > ${shellPath(done)}) & echo PARENT_DONE; exit 0`,
        background: true,
      });
      spawned = true;

      // The visible command really did finish (echoed PARENT_DONE, real exit 0) —
      // this is a VERIFIED completion, not a still-running/detached launch.
      expect(r.stdout).toContain("PARENT_DONE");
      expect(r.exitCode).toBe(0);
      // `backgrounded` used to be set true here too, conflating "directory
      // retained" with "still running, outcome unknown" — a genuinely finished
      // command must not claim to still be running.
      expect(r.backgrounded).toBeFalsy();
      // The explicit retention concept instead:
      expect(r.retained).toBe(true);
      expect(typeof r.retainedReason).toBe("string");
      expect(r.retainedReason!.length).toBeGreaterThan(0);
      // The handle is still returned so nothing about the retained directory is lost.
      expect(r.backgroundJob).toBeTruthy();
      expect(existsSync(r.backgroundJob!.dir)).toBe(true);

      writeFileSync(gate, "release"); await waitForFile(done);
      void scratch;
    } finally {
      writeFileSync(gate, "release"); if (spawned) await waitForFile(done);
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 15_000);

  it("C-1: a signal death with a LIVE DESCENDANT reports a KNOWN 'signal' outcome (not the neutral/detached shape), and discloses the retained job directory when the group cannot be proven empty", async () => {
    const { root, scratch } = makeFixture(); const gate = join(root, "release"), done = join(root, "descendant-done");
    let spawned = false;
    try {
      const exec = new PolyglotExecutor({ projectRoot: () => root });
      const r = await exec.execute({
        language: "shell",
        // Backgrounds a descendant loop, then signals ITSELF — the exact repro
        // background-round3-review.md's PROBE_C2 used.
        code: `(${gatedCommand(gate, "DESC_DONE")}; : > ${shellPath(done)}) & echo BEFORE_SIGNAL; kill -TERM $$`,
        background: true,
      });
      spawned = true;

      expect(r.stdout).toContain("BEFORE_SIGNAL");
      expect(r.exitCode).toBeNull();
      expect(r.outcome).toBe("signal");
      expect(r.signal).toBe("SIGTERM");
      // A KNOWN outcome must never claim to still be "running"/unknown.
      expect(r.backgrounded).toBeFalsy();
      if (r.retained) {
        // Timing-dependent whether the descendant is still alive at close time
        // (documented residual limit — not independently forceable to 100%):
        // when it IS retained, the disclosure must be complete, never dropped.
        expect(typeof r.retainedReason).toBe("string");
        expect(r.backgroundJob).toBeTruthy();
        expect(existsSync(r.backgroundJob!.dir)).toBe(true);
      }
      writeFileSync(gate, "release"); await waitForFile(done);
      void scratch;
    } finally {
      writeFileSync(gate, "release"); if (spawned) await waitForFile(done);
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 15_000);

  it("Rust compilation invokes the configured compiler with the source and output paths", async () => {
    const { root } = makeFixture();
    try {
      const argv = join(root, "compiler-argv");
      const compiler = process.platform === "win32"
        ? "C:\\definitely\\does\\not\\exist\\rustc-xyz.exe"
        : join(root, "compiler-stub");
      if (process.platform !== "win32") {
        writeFileSync(compiler, `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(argv)}\nexit 39\n`, { mode: 0o755 });
      }
      const exec = new PolyglotExecutor({
        projectRoot: root,
        runtimes: { ...detectRuntimes(), rust: compiler },
      });
      const result = await exec.execute({ language: "rust", code: "fn main() {}" });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Compilation failed:");
      if (process.platform === "win32") {
        // A missing absolute path distinguishes this from any PATH rustc on
        // Windows, where execFileSync cannot launch a POSIX script as a stub.
        expect(result.stderr).toContain(compiler);
      } else {
        // The stub exits before producing a binary; its argv file proves the
        // configured path ran rather than any installed rustc.
        const args = readFileSync(argv, "utf-8").trimEnd().split("\n");
        expect(args).toHaveLength(3);
        expect(args[0]).toMatch(/script\.rs$/);
        expect(args[1]).toBe("-o");
        expect(args[2]).toBe(args[0].replace(/\.rs$/, ""));
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 15_000);

  it("I-4: language:'rust' + background:true never allocates a durable bg/<id> job directory, even when #compileAndRun fails in the foreground", async () => {
    const { root, scratch } = makeFixture();
    try {
      const before = bgDirs(scratch);
      // A truthy Rust runtime selects #compileAndRun; the impossible absolute
      // compiler path makes its failure deterministic on hosts with or without
      // rustc, while still testing that no durable background directory is made.
      const missingCompiler = "/definitely/does/not/exist/rustc-xyz";
      const exec = new PolyglotExecutor({
        projectRoot: () => root,
        runtimes: { ...detectRuntimes(), rust: missingCompiler },
      });
      const r = await exec.execute({
        language: "rust", code: 'fn main() { println!("hi"); }', background: true,
      });
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain("Compilation failed:");
      expect(r.stderr).toContain(missingCompiler);
      // #compileAndRun never forwards `background` — unaffected by this fix.
      expect(r.backgrounded).toBeFalsy();
      expect(r.backgroundJob).toBeUndefined();
      // The actual point: no NEW entry under bg/ — the durable job directory was
      // never allocated for a language that cannot support background at all.
      expect(bgDirs(scratch)).toEqual(before);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 15_000);
});
