import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { testScratchPath } from "./testutil.js";

const skills = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../skills");
const sdd = process.env.SDD_SCRIPTS_ROOT ?? path.join(skills, "subagent-driven-development/scripts");
const inline = process.env.INLINE_SCRIPTS_ROOT ?? path.join(skills, "executing-plans/scripts");
const roots: string[] = [];
const headerLabel = "> **From the plan header.** Global Constraints bind this task.\n> Other header content is context; only the task below is assigned.\n\n";
const firstBrief = `${headerLabel}# Plan A\n\n---\n\n## Task 1: First\n\nA-only requirement.\n\n`;
const aclToolsAvailable = process.platform === "darwin" || (process.platform === "linux" &&
  spawnSync("setfacl", ["--version"]).status === 0 && spawnSync("getfacl", ["--version"]).status === 0);

function run(cwd: string, command: string, ...args: string[]) {
  return spawnSync(command, args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
}
function fixture(withCommit = true) {
  const root = fs.mkdtempSync(testScratchPath("plan-scripts-"));
  roots.push(root);
  expect(run(root, "git", "init", "-q", "-b", "main").status).toBe(0);
  fs.writeFileSync(path.join(root, "plan-a.md"), "# Plan A\n\n## Task 1: First\n\nA-only requirement.\n\n## Task 2: Second\n\nSecond requirement.\n");
  fs.writeFileSync(path.join(root, "plan-b.md"), "# Plan B\n\n## Task 1: First\n\nB-only requirement.\n");
  if (withCommit) commit(root, "initial");
  return root;
}
function commit(root: string, message: string) {
  expect(run(root, "git", "add", "plan-a.md", "plan-b.md").status).toBe(0);
  expect(run(root, "git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", message).status).toBe(0);
  return run(root, "git", "rev-parse", "HEAD").stdout.trim();
}
function script(root: string, dir: string, name: string, ...args: string[]) {
  return run(root, "bash", path.join(dir, name), ...args);
}
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe("plan artifacts", () => {
  it("requires an explicit nonempty destination for each helper", () => {
    const root = fixture();
    const base = run(root, "git", "rev-parse", "HEAD").stdout.trim();
    const head = commit(root, "change");
    for (const output of [[], [""]]) {
      expect(script(root, sdd, "task-brief", "plan-a.md", "1", ...output).status).toBe(2);
      expect(script(root, sdd, "review-package", "plan-a.md", base, head, ...output).status).toBe(2);
    }
    expect(fs.existsSync(path.join(root, ".superpowers"))).toBe(false);
  });

  it("refuses the plan itself, including a hard link, as a brief destination", () => {
    const root = fixture();
    const plan = path.join(root, "plan-a.md");
    const link = path.join(root, "same-plan.md");
    const original = fs.readFileSync(plan);
    fs.linkSync(plan, link);
    for (const out of [plan, link]) {
      const result = script(root, sdd, "task-brief", plan, "1", out);
      expect(result.status).toBe(2);
      expect(fs.readFileSync(plan)).toEqual(original);
    }
    const bin = path.join(root, "bin");
    const out = path.join(root, "brief.md");
    fs.mkdirSync(bin);
    fs.writeFileSync(out, "previous brief");
    fs.writeFileSync(path.join(bin, "awk"), '#!/bin/sh\nln -f "$BRIEF_PLAN" "$BRIEF_OUT"\nexec /usr/bin/awk "$@"\n', { mode: 0o755 });
    const replaced = run(root, "env", `PATH=${bin}${path.delimiter}${process.env.PATH}`, `BRIEF_PLAN=${plan}`, `BRIEF_OUT=${out}`, "bash", path.join(sdd, "task-brief"), plan, "1", out);
    expect(replaced.status).toBe(2);
    expect(fs.readFileSync(plan)).toEqual(original);
  });

  it("removes a partial package after git diff fails so it can be retried", () => {
    const root = fixture();
    const base = run(root, "git", "rev-parse", "HEAD").stdout.trim();
    const head = commit(root, "change");
    const bin = path.join(root, "bin");
    const out = path.join(root, "commits.diff");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "git"), '#!/bin/sh\nif [ "$1" = diff ]; then echo partial; exit 1; fi\nexec /usr/bin/git "$@"\n', { mode: 0o755 });
    const failed = run(root, "env", `PATH=${bin}${path.delimiter}${process.env.PATH}`, "bash", path.join(sdd, "review-package"), "plan-a.md", base, head, out);
    expect(failed.status).not.toBe(0);
    expect(fs.existsSync(out)).toBe(false);
    const retry = script(root, sdd, "review-package", "plan-a.md", base, head, out);
    expect(retry.status, retry.stderr).toBe(0);
    expect(fs.readFileSync(out, "utf8")).toContain("## Diff");
  });

  it("refuses to extract a brief from an unborn worktree", () => {
    const root = fixture(false);
    const out = path.join(root, "brief.md");
    const result = script(root, sdd, "task-brief", "plan-a.md", "1", out);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("base commit");
    expect(fs.existsSync(out)).toBe(false);
  });

  it("writes the committed diff and rejects invalid ranges without writing", () => {
    const root = fixture();
    const base = run(root, "git", "rev-parse", "HEAD").stdout.trim();
    fs.writeFileSync(path.join(root, "plan-a.md"), "## Task 1: Updated\n");
    const head = commit(root, "change");
    const dest = path.join(root, "valid.diff");
    const okay = script(root, sdd, "review-package", "plan-a.md", base, head, dest);
    expect(okay.status, okay.stderr).toBe(0);
    expect(fs.readFileSync(dest, "utf8")).toContain("+## Task 1: Updated");
    // An interrupted plan repeats the command for the same range.
    fs.writeFileSync(dest, `${fs.readFileSync(dest, "utf8").split("\n")[0]}\nunfinished`);
    const again = script(root, sdd, "review-package", "plan-a.md", base, head, dest);
    expect(again.status, again.stderr).toBe(0);
    expect(fs.readFileSync(dest, "utf8")).toContain("+## Task 1: Updated");
    const rejected = path.join(root, "rejected.diff");
    for (const [from, to, exit, error] of [
      [head, head, 3, "empty commit range"],
      [head, base, 3, "not a descendant"],
      ["missing", head, 2, "bad BASE"],
    ] as const) {
      const result = script(root, sdd, "review-package", "plan-a.md", from, to, rejected);
      expect(result.status).toBe(exit);
      expect(result.stderr).toContain(error);
      expect(fs.existsSync(rejected)).toBe(false);
    }
    expect(fs.existsSync(path.join(root, ".superpowers"))).toBe(false);
  });

  it("rejects a missing plan without writing either artifact", () => {
    const root = fixture();
    const out = path.join(root, "artifact");
    const base = run(root, "git", "rev-parse", "HEAD").stdout.trim();
    for (const result of [script(root, sdd, "task-brief", "missing.md", "1", out),
      script(root, sdd, "review-package", "missing.md", base, base, out)]) {
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("no such plan file");
      expect(fs.existsSync(out)).toBe(false);
    }
  });

  it("does not replace a prior diff or follow a dangling output symlink", () => {
    const root = fixture();
    const base = run(root, "git", "rev-parse", "HEAD").stdout.trim();
    const head = commit(root, "change");
    const previous = path.join(root, "previous.diff");
    const target = path.join(root, "missing.diff");
    const link = path.join(root, "linked.diff");
    fs.writeFileSync(previous, "previous output\n");
    fs.symlinkSync(target, link);
    for (const out of [previous, link]) {
      expect(script(root, sdd, "review-package", "plan-a.md", base, head, out).status).toBe(2);
    }
    expect(fs.readFileSync(previous, "utf8")).toBe("previous output\n");
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(target)).toBe(false);
  });

  it("leaves pre-existing flat and scoped artifacts and ignore rules unchanged", () => {
    const root = fixture();
    const base = run(root, "git", "rev-parse", "HEAD").stdout.trim();
    const head = commit(root, "change");
    const legacy = path.join(root, ".superpowers/sdd");
    fs.mkdirSync(path.join(legacy, "plan-a"), { recursive: true });
    const original = {
      "progress.md": "Plan: plan-b.md\nTask 1: complete\n",
      "plan-a/progress.md": "# Old scoped plan\r\nTask 1: complete\r\n",
      "plan-a/plan-path": "plan-a.md\n",
      ".gitignore": "*.log\n",
    };
    for (const [file, content] of Object.entries(original)) fs.writeFileSync(path.join(legacy, file), content);
    expect(script(root, sdd, "task-brief", "plan-a.md", "2", path.join(root, "brief.md")).status).toBe(0);
    expect(script(root, sdd, "review-package", "plan-a.md", base, head, path.join(root, "commits.diff")).status).toBe(0);
    for (const [file, content] of Object.entries(original)) {
      expect(fs.readFileSync(path.join(legacy, file))).toEqual(Buffer.from(content));
    }
    expect(fs.readdirSync(legacy).sort()).toEqual([".gitignore", "plan-a", "progress.md"]);
    expect(fs.readdirSync(path.join(legacy, "plan-a")).sort()).toEqual(["plan-path", "progress.md"]);
  });

  it("includes constraints but not sibling tasks or plan closing instructions", () => {
    const root = fixture();
    const out = path.join(root, "brief.md");
    fs.writeFileSync(path.join(root, "plan-a.md"), "# Plan\n## Global Constraints\nKeep APIs.\n### Task 1: Start\nFirst.\n### Task 2: Finish\nSecond.\n## Final verification\nRun everything.\n");
    const result = script(root, sdd, "task-brief", "plan-a.md", "2", out);
    expect(result.status, result.stderr).toBe(0);
    const brief = fs.readFileSync(out, "utf8");
    expect(brief).toContain("Keep APIs.");
    expect(brief).toContain("Second.");
    expect(brief).not.toMatch(/First\.|Run everything/);
    expect(fs.existsSync(path.join(root, ".superpowers"))).toBe(false);
    expect(result.stderr).toContain("ends before");
  });

  it.each([
    {
      name: "nested task and notes",
      plan: "# Plan\n## Global Constraints\n- Node 22 only\n## Task 1: Parser\nDo the parser.\n### Task 1.1: Tokenizer\nWrite the tokenizer.\n## Notes\nKeep the API stable.\n## Task 2: Printer\nPrint.\n",
      task: "1",
      expected: `${headerLabel}# Plan\n## Global Constraints\n- Node 22 only\n\n---\n\n## Task 1: Parser\nDo the parser.\n### Task 1.1: Tokenizer\nWrite the tokenizer.\n## Notes\nKeep the API stable.\n`,
      warnOnCut: false,
    },
    {
      name: "same-depth steps",
      plan: "# Plan\n### Task 1: Parser\n### Step 1: Write the failing test\nAdd parser.test.ts.\n### Step 2: Implement\nWrite parser.ts.\n### Task 2: Printer\nPrint.\n",
      task: "1",
      expected: `${headerLabel}# Plan\n\n---\n\n### Task 1: Parser\n### Step 1: Write the failing test\nAdd parser.test.ts.\n### Step 2: Implement\nWrite parser.ts.\n`,
      warnOnCut: false,
    },
    {
      name: "nested numbered and lettered tasks with notes",
      plan: "## Task 1: Parser\nDo the parser.\n### Task 1.1: Tokenizer\nTokenize.\n#### Task 1a: Lexer\nLex.\n## Notes\nKeep the API.\n## Task 2: Printer\nPrint.\n",
      task: "1",
      expected: "## Task 1: Parser\nDo the parser.\n### Task 1.1: Tokenizer\nTokenize.\n#### Task 1a: Lexer\nLex.\n## Notes\nKeep the API.\n",
      warnOnCut: false,
    },
    {
      name: "last task before higher-rank closing checks",
      plan: "# Plan\n### Task 1: Parser\nParse.\n### Task 2: Printer\nPrint.\n#### Task 2.1: Format\nFormat.\n##### Task 2a: Output\nWrite output.\n#### Step 1: Verify\nCheck output.\n## Final verification\nRun everything.\n",
      task: "2",
      expected: `${headerLabel}# Plan\n\n---\n\n### Task 2: Printer\nPrint.\n#### Task 2.1: Format\nFormat.\n##### Task 2a: Output\nWrite output.\n#### Step 1: Verify\nCheck output.\n`,
      warnOnCut: true,
    },
    {
      name: "last task with same-depth closing checks",
      plan: "# Plan\n### Task 1: Parser\nParse.\n### Task 2: Printer\nPrint.\n### Final verification\nRun everything.\n",
      task: "2",
      expected: `${headerLabel}# Plan\n\n---\n\n### Task 2: Printer\nPrint.\n`,
      warnOnCut: true,
    },
    {
      name: "non-last task followed by a higher-rank section",
      plan: "# Plan\n### Task 1: Parser\nParse.\n## Other section\nNot task one.\n### Task 2: Printer\nPrint.\n",
      task: "1",
      expected: `${headerLabel}# Plan\n\n---\n\n### Task 1: Parser\nParse.\n## Other section\nNot task one.\n`,
      warnOnCut: false,
    },
    {
      name: "same-depth step before a last task's nested heading",
      plan: "### Task 1: Work\nStart.\n### Step 1: Prepare\nPrepare.\n#### Task 1.1: Detail\nFinish.\n### Final verification\nRun everything.\n",
      task: "1",
      expected: "### Task 1: Work\nStart.\n### Step 1: Prepare\nPrepare.\n#### Task 1.1: Detail\nFinish.\n",
      warnOnCut: true,
    },
    {
      name: "lettered sub-task before an alphanumeric next task",
      plan: "### Task 1: Work\nStart.\n#### Task 1.a: Detail\nFinish.\n### Task A2: Other\nOther work.\n",
      task: "1",
      expected: "### Task 1: Work\nStart.\n#### Task 1.a: Detail\nFinish.\n",
      warnOnCut: false,
    },
    {
      name: "blank heading in the last task",
      plan: "### Task 1: Work\nStart.\n### \nContinue.\n### Final verification\nRun everything.\n",
      task: "1",
      expected: "### Task 1: Work\nStart.\n### \nContinue.\n",
      warnOnCut: true,
    },
  ])("extracts the whole $name brief", ({ plan, task, expected, warnOnCut }) => {
    const root = fixture();
    fs.writeFileSync(path.join(root, "plan-a.md"), plan);
    const out = path.join(root, "brief.md");
    const result = script(root, sdd, "task-brief", "plan-a.md", task, out);
    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(out, "utf8")).toBe(expected);
    expect(result.stderr.includes("ends before")).toBe(warnOnCut);
  });

  it.each([false, true])("refuses an output directory (symlink: %s) without writing", (symlink) => {
    const root = fixture();
    const dir = path.join(root, "outdir");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "sentinel"), "keep");
    const out = symlink ? path.join(root, "outlink") : dir;
    if (symlink) fs.symlinkSync(dir, out);
    const before = fs.readdirSync(root);
    const result = script(root, sdd, "task-brief", "plan-a.md", "1", out);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("output path is a directory");
    expect(result.stdout).toBe("");
    expect(fs.readdirSync(root)).toEqual(before);
    expect(fs.readdirSync(dir)).toEqual(["sentinel"]);
    expect(fs.readFileSync(path.join(dir, "sentinel"), "utf8")).toBe("keep");
  });

  it.each([false, true])("refuses a symlinked brief (dangling: %s)", (dangling) => {
    const root = fixture();
    const target = path.join(root, "target.md");
    const out = path.join(root, "brief.md");
    if (!dangling) fs.writeFileSync(target, "do not change");
    fs.symlinkSync(target, out);
    const result = script(root, sdd, "task-brief", "plan-a.md", "1", out);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("symlink");
    expect(result.stdout).toBe("");
    expect(fs.lstatSync(out).isSymbolicLink()).toBe(true);
    if (dangling) expect(fs.existsSync(target)).toBe(false);
    else expect(fs.readFileSync(target, "utf8")).toBe("do not change");
  });

  it.each(["file", "symlink"])("refuses a %s appearing while extracting a new brief", (kind) => {
    const root = fixture();
    const bin = path.join(root, "bin");
    const out = path.join(root, "brief.md");
    const victim = path.join(root, "target.md");
    fs.mkdirSync(bin);
    fs.writeFileSync(victim, "do not change");
    const create = kind === "file" ? 'printf rival > "$BRIEF_OUT"' : 'ln -s "$BRIEF_VICTIM" "$BRIEF_OUT"';
    fs.writeFileSync(path.join(bin, "awk"), `#!/bin/sh\n${create}\nexec /usr/bin/awk "$@"\n`, { mode: 0o755 });
    const result = run(root, "env", `PATH=${bin}${path.delimiter}${process.env.PATH}`, `BRIEF_OUT=${out}`, `BRIEF_VICTIM=${victim}`, "bash", path.join(sdd, "task-brief"), "plan-a.md", "1", out);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(fs.readFileSync(victim, "utf8")).toBe("do not change");
    if (kind === "file") expect(fs.readFileSync(out, "utf8")).toBe("rival");
    else expect(fs.lstatSync(out).isSymbolicLink()).toBe(true);
  });

  it.each([false, true])("creates no extra output file during extraction (existing: %s)", (existing) => {
    const root = fixture();
    const dir = path.join(root, "output");
    const bin = path.join(root, "bin");
    const capture = path.join(root, "observed-files");
    fs.mkdirSync(dir);
    fs.mkdirSync(bin);
    const out = path.join(dir, "brief.md");
    if (existing) fs.writeFileSync(out, "previous");
    fs.writeFileSync(path.join(bin, "awk"), `#!/bin/sh
/bin/ls -A "$CHECK_DIR" > "$CHECK_CAPTURE" || exit 1
exec /usr/bin/awk "$@"
`, { mode: 0o755 });
    const result = run(root, "env", `PATH=${bin}${path.delimiter}${process.env.PATH}`, `CHECK_DIR=${dir}`, `CHECK_CAPTURE=${capture}`, "bash", path.join(sdd, "task-brief"), "plan-a.md", "1", out);
    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(capture, "utf8")).toBe(existing ? "brief.md\n" : "");
    expect(fs.readdirSync(dir)).toEqual(["brief.md"]);
    expect(fs.readFileSync(out, "utf8")).toBe(firstBrief);
  });

  it("preserves every trailing newline and reports the matching line count", () => {
    const root = fixture();
    const out = path.join(root, "brief.md");
    fs.writeFileSync(path.join(root, "plan-a.md"), "## Task 1: First\nLine.\n\n\n");
    const result = script(root, sdd, "task-brief", "plan-a.md", "1", out);
    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(out, "utf8")).toBe("## Task 1: First\nLine.\n\n\n");
    expect(result.stdout).toBe(`wrote ${out}: 4 lines\n`);
  });

  it.each([
    { label: "0600", mode: 0o600, mask: "0022" },
    { label: "0640", mode: 0o640, mask: "0022" },
    { label: "0640 under umask 0077", mode: 0o640, mask: "0077" },
    { label: "1640 with the sticky bit", mode: 0o1640, mask: "0022" },
  ])("preserves an existing brief's mode $label", ({ mode, mask }) => {
    const root = fixture();
    const out = path.join(root, "brief.md");
    fs.writeFileSync(out, "previous");
    fs.chmodSync(out, mode);
    const before = fs.statSync(out);
    const result = run(root, "bash", "-c", 'umask "$1"; shift; exec bash "$@"', "brief-test", mask, path.join(sdd, "task-brief"), "plan-a.md", "1", out);
    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(out, "utf8")).toContain("A-only requirement");
    const after = fs.statSync(out);
    expect(after.ino).toBe(before.ino);
    expect(after.uid).toBe(before.uid);
    expect(after.gid).toBe(before.gid);
    expect(after.mode & 0o7777).toBe(mode);
  });

  it("preserves an existing 0640 brief's group", () => {
    const root = fixture();
    const out = path.join(root, "brief.md");
    fs.writeFileSync(out, "previous");
    const alternate = process.getgroups?.().find((gid) => gid !== fs.statSync(out).gid);
    if (alternate !== undefined) {
      try { fs.chownSync(out, -1, alternate); } catch { /* The filesystem may reject supplementary groups. */ }
    }
    fs.chmodSync(out, 0o640);
    const group = fs.statSync(out).gid;
    const result = script(root, sdd, "task-brief", "plan-a.md", "1", out);
    expect(result.status, result.stderr).toBe(0);
    expect(fs.statSync(out).gid).toBe(group);
    expect(fs.statSync(out).mode & 0o7777).toBe(0o640);
    expect(fs.readFileSync(out, "utf8")).toContain("A-only requirement");
  });

  it("preserves an existing brief's ACL when ACL tools are available", () => {
    const root = fixture();
    const out = path.join(root, "brief.md");
    fs.writeFileSync(out, "previous");
    fs.chmodSync(out, 0o600);
    let readAcl: (() => string) | undefined;
    if (process.platform === "darwin") {
      const set = run(root, "/bin/chmod", "+a", "everyone allow readattr", out);
      expect(set.status, set.stderr).toBe(0);
      readAcl = () => run(root, "/bin/ls", "-le", out).stdout.split("\n").slice(1).join("\n");
      expect(readAcl()).toContain("group:everyone");
    } else if (process.platform === "linux" && aclToolsAvailable) {
      const set = run(root, "setfacl", "-m", "u:65534:r--", out);
      expect(set.status, set.stderr).toBe(0);
      readAcl = () => run(root, "getfacl", "-c", out).stdout;
      expect(readAcl()).toMatch(/^user:[^:]+:r--/m);
    }
    const acl = readAcl?.();
    const before = fs.statSync(out);
    const result = script(root, sdd, "task-brief", "plan-a.md", "1", out);
    expect(result.status, result.stderr).toBe(0);
    const after = fs.statSync(out);
    expect(after.ino).toBe(before.ino);
    expect(after.mode & 0o7777).toBe(before.mode & 0o7777);
    expect(readAcl?.()).toBe(acl);
    expect(fs.readFileSync(out, "utf8")).toContain("A-only requirement");
  });

  it("reports the line count for a write-only existing brief", () => {
    const root = fixture();
    const out = path.join(root, "brief.md");
    fs.writeFileSync(out, "previous");
    fs.chmodSync(out, 0o200);
    const before = fs.statSync(out);
    const result = script(root, sdd, "task-brief", "plan-a.md", "1", out);
    expect(fs.statSync(out).ino).toBe(before.ino);
    expect(fs.statSync(out).mode & 0o7777).toBe(0o200);
    if (result.status !== 0) {
      expect(result.status).not.toBeNull();
      expect(result.stderr).toMatch(/Permission denied|Operation not permitted|Read-only file system/);
      expect(result.stdout).not.toContain("wrote ");
      fs.chmodSync(out, 0o600);
      expect(fs.readFileSync(out, "utf8")).toBe("previous");
      return;
    }
    expect(result.stdout).toBe(`wrote ${out}: ${firstBrief.split("\n").length - 1} lines\n`);
  });

  it("reports the line count when a new brief is write-only", () => {
    const root = fixture();
    const out = path.join(root, "brief.md");
    const result = run(root, "bash", "-c", 'umask 0477; exec bash "$@"', "brief-test", path.join(sdd, "task-brief"), "plan-a.md", "1", out);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(`wrote ${out}: ${firstBrief.split("\n").length - 1} lines\n`);
    expect(fs.statSync(out).mode & 0o7777).toBe(0o200);
  });

  it("creates a new brief like a normal file in the same directory", () => {
    const root = fixture();
    const dir = path.join(root, "output");
    fs.mkdirSync(dir);
    if (process.platform === "darwin") {
      const acl = run(root, "/bin/chmod", "+a", "everyone allow readattr,file_inherit", dir);
      expect(acl.status, acl.stderr).toBe(0);
    } else if (process.platform === "linux" && run(root, "setfacl", "--version").status === 0) {
      const acl = run(root, "setfacl", "-m", "d:u::rwx,d:g::rwx,d:o::rwx", dir);
      expect(acl.status, acl.stderr).toBe(0);
    }
    const normal = path.join(dir, "normal.md");
    const out = path.join(dir, "brief.md");
    const create = run(root, "bash", "-c", 'umask 0077; : > "$1"', "brief-test", normal);
    expect(create.status, create.stderr).toBe(0);
    const result = run(root, "bash", "-c", 'umask 0077; exec bash "$@"', "brief-test", path.join(sdd, "task-brief"), "plan-a.md", "1", out);
    expect(result.status, result.stderr).toBe(0);
    expect(fs.statSync(out).mode & 0o7777).toBe(fs.statSync(normal).mode & 0o7777);
    expect(fs.statSync(out).gid).toBe(fs.statSync(normal).gid);
    if (process.platform === "darwin") {
      const acl = (file: string) => run(root, "/bin/ls", "-le", file).stdout.split("\n").slice(1);
      expect(acl(out)).toEqual(acl(normal));
    } else if (process.platform === "linux" && run(root, "getfacl", "--version").status === 0) {
      expect(run(root, "getfacl", "-c", out).stdout).toBe(run(root, "getfacl", "-c", normal).stdout);
    }
    expect(fs.readFileSync(out, "utf8")).toContain("A-only requirement");
  });

  it.each([
    ["0022", 0o644],
    ["0027", 0o640],
    ["0077", 0o600],
    ["0000", 0o666],
    ["0377", 0o400],
  ])("creates a brief with the default mode for umask %s", (mask, mode) => {
    const root = fixture();
    const out = path.join(root, "brief.md");
    const result = run(root, "bash", "-c", 'umask "$1"; shift; exec bash "$@"', "brief-test", mask, path.join(sdd, "task-brief"), "plan-a.md", "1", out);
    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(out, "utf8")).toContain("A-only requirement");
    expect(fs.statSync(out).mode & 0o7777).toBe(mode);
  });

  it("preserves a brief whose relative path begins with a dash", () => {
    const root = fixture();
    const out = path.join(root, "-brief.md");
    fs.writeFileSync(out, "previous");
    fs.chmodSync(out, 0o600);
    const result = run(root, "bash", path.join(sdd, "task-brief"), "plan-a.md", "1", "-brief.md");
    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(out, "utf8")).toContain("A-only requirement");
    expect(fs.statSync(out).mode & 0o7777).toBe(0o600);
  });

  it.each([
    { name: "a broken fence hides another task", plan: "## Task 1: Start\n~~~text\n## Task 2: Finish\n", task: "1", status: 4 },
    { name: "the requested task is missing", plan: "## Task 1: Start\nWork.\n", task: "2", status: 3 },
  ])("keeps the previous brief when $name", ({ plan, task, status }) => {
    const root = fixture();
    const dir = path.join(root, "output");
    fs.mkdirSync(dir);
    const out = path.join(dir, "brief.md");
    const previous = Buffer.from([0, 1, 2, 10, 255]);
    fs.writeFileSync(out, previous);
    const inode = fs.statSync(out).ino;
    fs.writeFileSync(path.join(root, "plan-a.md"), plan);
    const result = script(root, sdd, "task-brief", "plan-a.md", task, out);
    expect(result.status).toBe(status);
    expect(result.stdout).toBe("");
    expect(fs.readFileSync(out)).toEqual(previous);
    expect(fs.statSync(out).ino).toBe(inode);
    expect(fs.readdirSync(dir)).toEqual(["brief.md"]);
  });

  it("does not create an artifact or workspace when a task is missing", () => {
    const root = fixture();
    const result = script(root, sdd, "task-brief", "plan-a.md", "99", path.join(root, "brief.md"));
    expect(result.status).toBe(3);
    expect(fs.existsSync(path.join(root, ".superpowers"))).toBe(false);
    expect(fs.existsSync(path.join(root, "brief.md"))).toBe(false);
  });

  it("ignores fenced task headings and writes an explicit brief destination", () => {
    const root = fixture();
    fs.writeFileSync(path.join(root, "plan-a.md"), "```md\n## Task 1: Fake\n```\n## Task 1: Real\nActual work.\n");
    const out = path.join(root, "brief.md");
    const result = script(root, sdd, "task-brief", "plan-a.md", "1", out);
    expect(result.status, result.stderr).toBe(0);
    const brief = fs.readFileSync(out, "utf8");
    expect(brief).toContain("Actual work.");
    expect(brief.slice(brief.lastIndexOf("\n---\n") + 5)).not.toContain("Fake");
  });

  it("writes independent briefs for same-name plans, including a plan outside a linked worktree", () => {
    const root = fixture();
    const linked = path.join(root, "linked");
    expect(run(root, "git", "worktree", "add", "-qb", "linked", linked).status).toBe(0);
    for (const [where, requirement] of [[root, "external requirement"], [linked, "local requirement"]]) {
      fs.writeFileSync(path.join(where, "plan.md"), `## Task 1: Work\n${requirement}\n`);
    }
    for (const [where, requirement] of [[root, "external requirement"], [linked, "local requirement"]]) {
      const outputDir = path.join(linked, where === root ? "external" : "local");
      fs.mkdirSync(outputDir);
      const out = path.join(outputDir, "brief.md");
      const result = script(linked, sdd, "task-brief", path.join(where, "plan.md"), "1", out);
      expect(result.status, result.stderr).toBe(0);
      expect(fs.readFileSync(out, "utf8")).toBe(`## Task 1: Work\n${requirement}\n`);
    }
    for (const where of [root, linked]) expect(fs.existsSync(path.join(where, ".superpowers"))).toBe(false);
  });

  it("runs both explicit helpers through Bash with executable bits stripped", () => {
    const root = fixture();
    const copies = path.join(root, "scripts");
    fs.mkdirSync(copies);
    for (const name of ["task-brief", "review-package"]) {
      fs.copyFileSync(path.join(sdd, name), path.join(copies, name));
      fs.chmodSync(path.join(copies, name), 0o644);
    }
    const base = run(root, "git", "rev-parse", "HEAD").stdout.trim();
    const brief = path.join(root, "brief.md");
    const extracted = script(root, copies, "task-brief", "plan-a.md", "1", brief);
    expect(extracted.status, extracted.stderr).toBe(0);
    expect(fs.readFileSync(brief, "utf8")).toBe(firstBrief);
    fs.appendFileSync(path.join(root, "plan-a.md"), "Committed change.\n");
    const head = commit(root, "change");
    const diff = path.join(root, "commits.diff");
    const packed = script(root, copies, "review-package", "plan-a.md", base, head, diff);
    expect(packed.status, packed.stderr).toBe(0);
    expect(fs.readFileSync(diff, "utf8")).toContain("+Committed change.");
    expect(fs.existsSync(path.join(root, ".superpowers"))).toBe(false);
  });

});

it("does not ship the four retired helpers", () => {
  for (const name of ["task-start", "task-done"]) expect(fs.existsSync(path.join(inline, name))).toBe(false);
  for (const name of ["sdd-workspace", "sdd-cleanup"]) expect(fs.existsSync(path.join(sdd, name))).toBe(false);
});
