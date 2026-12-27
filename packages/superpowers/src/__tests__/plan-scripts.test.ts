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
function workspace(root: string, plan: string) {
  const result = script(root, sdd, "sdd-workspace", plan);
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe("plan-scoped SDD workspace and artifacts", () => {
  it("requires a real plan and isolates two plans with an ignored workspace", () => {
    const root = fixture();
    expect(script(root, sdd, "sdd-workspace").status).toBe(2);
    expect(script(root, sdd, "sdd-workspace", "missing.md").status).toBe(2);
    const a = workspace(root, "plan-a.md");
    const b = workspace(root, "plan-b.md");
    expect(a).toBe(path.join(root, ".superpowers/sdd/plan-a"));
    expect(b).toBe(path.join(root, ".superpowers/sdd/plan-b"));
    expect(fs.readFileSync(path.join(a, "plan-path"), "utf8")).toBe("plan-a.md\n");
    expect(fs.readFileSync(path.join(root, ".superpowers/sdd/.gitignore"), "utf8")).toBe("*\n");
    expect(run(root, "git", "status", "--porcelain").stdout).not.toContain(".superpowers");
    expect(workspace(root, path.join(root, "plan-a.md"))).toBe(a);
  });

  it("preserves project ignore rules on creation and recovery", () => {
    const root = fixture();
    const ignore = path.join(root, ".superpowers/sdd/.gitignore");
    fs.mkdirSync(path.dirname(ignore), { recursive: true });
    fs.writeFileSync(ignore, "*.log\n");
    const dir = workspace(root, "plan-a.md");
    expect(workspace(root, "plan-a.md")).toBe(dir);
    expect(fs.readFileSync(ignore, "utf8")).toBe("*.log\n");
  });

  it("disambiguates identical basenames, protects foreign ownership and keeps both briefs", () => {
    const root = fixture();
    for (const side of ["alpha", "beta"]) {
      const dir = path.join(root, "docs", side);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "plan.md"), `## Task 1: First\n\n${side}-only requirement.\n`);
    }
    const a = workspace(root, "docs/alpha/plan.md");
    const b = workspace(root, "docs/beta/plan.md");
    expect(a).not.toBe(b);
    expect(workspace(root, "docs/alpha/../alpha/plan.md")).toBe(a);
    for (const [side, dir] of [["alpha", a], ["beta", b]]) {
      expect(script(root, sdd, "task-brief", `docs/${side}/plan.md`, "1").status).toBe(0);
      expect(fs.readFileSync(path.join(dir, "task-1-brief.md"), "utf8")).toContain(`${side}-only requirement`);
    }
    fs.mkdirSync(path.join(root, ".superpowers/sdd/plan-a"));
    fs.writeFileSync(path.join(root, ".superpowers/sdd/plan-a/plan-path"), "someone-else.md\n");
    fs.writeFileSync(path.join(root, ".superpowers/sdd/plan-a/progress.md"), "foreign progress\n");
    expect(workspace(root, "plan-a.md")).not.toBe(path.join(root, ".superpowers/sdd/plan-a"));
    expect(fs.readFileSync(path.join(root, ".superpowers/sdd/plan-a/progress.md"), "utf8")).toBe("foreign progress\n");
  });

  it("resumes a flat legacy ledger without an identity line and never deletes it", () => {
    const root = fixture();
    const old = path.join(root, ".superpowers/sdd");
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, "progress.md"), "Plan: plan-a.md\nTask 1: complete (commits abc..def, review clean)\n");
    const result = workspace(root, "plan-a.md");
    expect(result).toBe(old);
    expect(fs.readFileSync(path.join(old, "progress.md"), "utf8")).toContain("Task 1: complete");
    expect(workspace(root, "plan-a.md")).toBe(old);
    expect(script(root, sdd, "task-brief", "plan-a.md", "2").status).toBe(0);
    expect(fs.readFileSync(path.join(old, "task-2-brief.md"), "utf8")).toContain("Second requirement");
    expect(script(root, sdd, "sdd-cleanup", "plan-a.md").status).toBe(2);
    expect(fs.existsSync(path.join(old, "progress.md"))).toBe(true);
    const other = script(root, sdd, "sdd-workspace", "plan-b.md");
    expect(other.status).not.toBe(0);
    expect(other.stderr).toContain("legacy ledger belongs to another plan");
    expect(fs.existsSync(path.join(old, "progress.md"))).toBe(true);
  });

  it("refuses a flat legacy ledger naming another plan or lacking evidence without explicit opt-in", () => {
    const root = fixture();
    const old = path.join(root, ".superpowers/sdd");
    fs.mkdirSync(old, { recursive: true });
    const ledger = path.join(old, "progress.md");
    fs.writeFileSync(ledger, "# old ledger\nTask 0: complete\nPlan: plan-b.md\nTask 1: complete\n");
    const foreign = script(root, sdd, "sdd-workspace", "plan-a.md");
    expect(foreign.status).toBe(2);
    expect(foreign.stderr).toContain("legacy ledger names another plan");
    expect(fs.existsSync(path.join(old, "plan-path"))).toBe(false);
    const optInForeign = script(root, sdd, "sdd-workspace", "--adopt-legacy", "plan-a.md");
    expect(optInForeign.status).toBe(2);
    expect(optInForeign.stderr).toContain("legacy ledger names another plan");
    expect(fs.existsSync(path.join(old, "plan-path"))).toBe(false);
    fs.writeFileSync(ledger, "Task 1: complete\n");
    const unknown = script(root, sdd, "sdd-workspace", "plan-a.md");
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toMatch(/adopt-legacy/);
    expect(fs.existsSync(path.join(old, "plan-path"))).toBe(false);
    const adopted = script(root, sdd, "sdd-workspace", "--adopt-legacy", "plan-a.md");
    expect(adopted.status, adopted.stderr).toBe(0);
    expect(adopted.stdout.trim()).toBe(old);
    const second = script(root, sdd, "sdd-workspace", "plan-b.md");
    expect(second.status).toBe(2);
    expect(second.stderr).toContain("legacy ledger belongs to another plan");
    expect(fs.readFileSync(path.join(old, "plan-path"), "utf8")).toBe("plan-a.md\n");
  });

  it("refuses flat legacy identity headers and formatted foreign plan references", () => {
    const root = fixture();
    const old = path.join(root, ".superpowers/sdd");
    fs.mkdirSync(old, { recursive: true });
    const ledger = path.join(old, "progress.md");
    for (const header of ["# SDD ledger — plan: plan-b.md", "**Plan:** plan-b.md", "- `Plan:` plan-b.md", "## Plan: plan-b.md", "plan: plan-b.md", "> Plan: plan-b.md", "Plan file: plan-b.md"]) {
      fs.writeFileSync(ledger, `${header}\nTask 1: complete\n`);
      const result = script(root, sdd, "sdd-workspace", "--adopt-legacy", "plan-a.md");
      expect(result.status, header).toBe(2);
      expect(result.stderr, header).toContain("legacy ledger names another plan");
      expect(fs.existsSync(path.join(old, "plan-path")), header).toBe(false);
    }
  });

  it("adopts a flat ledger with a matching formatted plan reference without opt-in", () => {
    const root = fixture();
    const old = path.join(root, ".superpowers/sdd");
    fs.mkdirSync(old, { recursive: true });
    for (const header of ["**Plan:** plan-a.md", "## Plan: plan-a.md", "plan: plan-a.md", "> Plan: plan-a.md", "Plan file: plan-a.md"]) {
      fs.rmSync(path.join(old, "plan-path"), { force: true });
      fs.writeFileSync(path.join(old, "progress.md"), `${header}\nTask 1: complete\n`);
      const result = script(root, sdd, "sdd-workspace", "plan-a.md");
      expect(result.status, header + result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe(old);
      expect(fs.readFileSync(path.join(old, "plan-path"), "utf8")).toBe("plan-a.md\n");
    }
  });

  it("refuses a flat ledger referencing a missing plan directory even with opt-in", () => {
    const root = fixture();
    const old = path.join(root, ".superpowers/sdd");
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, "progress.md"), "Plan: gone/plan-a.md\nTask 1: complete\n");
    const result = script(root, sdd, "sdd-workspace", "--adopt-legacy", "plan-a.md");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("legacy ledger names another plan");
    expect(fs.existsSync(path.join(old, "plan-path"))).toBe(false);
  });

  it("prefers an owned scoped ledger over a foreign flat legacy ledger", () => {
    const root = fixture();
    const dir = workspace(root, "plan-a.md");
    fs.writeFileSync(path.join(dir, "progress.md"), "# SDD ledger — plan: ./plan-a.md  \r\nTask 1: complete\n");
    const old = path.join(root, ".superpowers/sdd");
    fs.writeFileSync(path.join(old, "progress.md"), "Plan: plan-b.md\nTask 1: complete\n");
    expect(workspace(root, "plan-a.md")).toBe(dir);
    expect(fs.existsSync(path.join(old, "plan-path"))).toBe(false);
  });

  it("does not let an empty unowned scoped directory hide a foreign flat ledger", () => {
    const root = fixture();
    const base = path.join(root, ".superpowers/sdd");
    fs.mkdirSync(path.join(base, "plan-a"), { recursive: true });
    fs.writeFileSync(path.join(base, "progress.md"), "Plan: plan-b.md\nTask 1: complete\n");
    const result = script(root, sdd, "sdd-workspace", "plan-a.md");
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/legacy ledger names another plan/);
    expect(fs.existsSync(path.join(base, "plan-a/plan-path"))).toBe(false);
  });

  it("refuses cleanup of a canonically identified flat ledger even with a matching marker", () => {
    const root = fixture();
    const base = path.join(root, ".superpowers/sdd");
    fs.mkdirSync(path.join(base, "plan-b"), { recursive: true });
    fs.writeFileSync(path.join(base, "progress.md"), "# SDD ledger — plan: plan-a.md\n");
    fs.writeFileSync(path.join(base, "plan-path"), "plan-a.md\n");
    fs.writeFileSync(path.join(base, "plan-b/progress.md"), "sibling\n");
    expect(script(root, sdd, "sdd-cleanup", "plan-a.md").status).toBe(2);
    expect(fs.readFileSync(path.join(base, "progress.md"), "utf8")).toContain("plan-a.md");
    expect(fs.readFileSync(path.join(base, "plan-b/progress.md"), "utf8")).toBe("sibling\n");
  });

  it("cleanup deletes only an owned scoped workspace and preserves flat and sibling ledgers", () => {
    const root = fixture();
    const a = workspace(root, "plan-a.md");
    const b = workspace(root, "plan-b.md");
    const old = path.join(root, ".superpowers/sdd/progress.md");
    fs.writeFileSync(path.join(a, "progress.md"), "# SDD ledger — plan: plan-a.md\nTask 1: complete\n");
    fs.writeFileSync(path.join(b, "progress.md"), "# SDD ledger — plan: plan-b.md\nTask 1: complete\n");
    fs.writeFileSync(old, "Plan: plan-b.md\nlegacy\n");
    expect(script(root, sdd, "sdd-cleanup", "plan-a.md").status).toBe(0);
    expect(fs.existsSync(a)).toBe(false);
    expect(fs.existsSync(path.join(b, "progress.md"))).toBe(true);
    expect(fs.readFileSync(old, "utf8")).toContain("legacy");
  });

  it("cleanup accepts normalized identities and does not create a missing workspace", () => {
    const root = fixture();
    const base = path.join(root, ".superpowers/sdd");
    expect(script(root, sdd, "sdd-cleanup", "plan-a.md").status).toBe(2);
    expect(fs.existsSync(base)).toBe(false);
    const dir = workspace(root, "plan-a.md");
    fs.writeFileSync(path.join(dir, "progress.md"), "# SDD ledger — plan: ./plan-a.md  \r\n");
    expect(script(root, sdd, "sdd-cleanup", "plan-a.md").status).toBe(0);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("cleanup accepts a normalized scoped identity", () => {
    const root = fixture();
    const dir = workspace(root, "plan-a.md");
    fs.writeFileSync(path.join(dir, "progress.md"), "# SDD ledger — plan: ./plan-a.md  \r\n");
    const result = script(root, sdd, "sdd-cleanup", "plan-a.md");
    expect(result.status, result.stderr).toBe(0);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("refuses a symlinked base on the first call without writing outside", () => {
    for (const level of [".superpowers", ".superpowers/sdd"]) {
      const root = fixture();
      const outside = path.join(root, "outside");
      fs.mkdirSync(outside);
      if (level === ".superpowers/sdd") fs.mkdirSync(path.join(root, ".superpowers"));
      fs.symlinkSync(outside, path.join(root, level));
      const result = script(root, sdd, "sdd-workspace", "plan-a.md");
      expect(result.status, level).toBe(2);
      expect(fs.readdirSync(outside), level).toEqual([]);
      expect(script(root, sdd, "sdd-cleanup", "plan-a.md").status).toBe(2);
    }
  });

  it("does not claim a scoped ledger with an unresolved identity", () => {
    const root = fixture();
    const dir = path.join(root, ".superpowers/sdd/plan-a");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "progress.md"), "# SDD ledger — plan: gone/plan-a.md\n");
    const result = script(root, sdd, "sdd-workspace", "plan-a.md");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).not.toBe(dir);
    expect(fs.existsSync(path.join(dir, "plan-path"))).toBe(false);
    fs.writeFileSync(path.join(dir, "plan-path"), "plan-a.md\n");
    const second = script(root, sdd, "sdd-workspace", "plan-a.md");
    expect(second.status).toBe(2);
    expect(second.stderr).toContain("workspace ledger identifies a different plan");
  });

  it("rejects a scoped symlink escape even when the external workspace claims this plan", () => {
    const root = fixture();
    const base = path.join(root, ".superpowers/sdd");
    const outside = path.join(root, "outside");
    fs.mkdirSync(base, { recursive: true });
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "plan-path"), "plan-a.md\n");
    fs.writeFileSync(path.join(outside, "progress.md"), "# SDD ledger — plan: plan-a.md\n");
    fs.symlinkSync(outside, path.join(base, "plan-a"));
    const result = script(root, sdd, "sdd-workspace", "plan-a.md");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("workspace escapes .superpowers/sdd");
    const cleanup = script(root, sdd, "sdd-cleanup", "plan-a.md");
    expect(cleanup.status).toBe(2);
    expect(cleanup.stderr).toContain("workspace escapes .superpowers/sdd");
    expect(fs.readFileSync(path.join(outside, "plan-path"), "utf8")).toBe("plan-a.md\n");
    expect(fs.readFileSync(path.join(outside, "progress.md"), "utf8")).toBe("# SDD ledger — plan: plan-a.md\n");
  });

  it("cleanup refuses adopted markerless scoped workspaces and symlinked outside paths", () => {
    const root = fixture();
    const a = workspace(root, "plan-a.md");
    fs.writeFileSync(path.join(a, "progress.md"), "Task 1: complete\n");
    expect(script(root, sdd, "sdd-cleanup", "plan-a.md").status).toBe(2);
    expect(fs.existsSync(path.join(a, "progress.md"))).toBe(true);
    const b = workspace(root, "plan-b.md");
    fs.writeFileSync(path.join(b, "progress.md"), "# SDD ledger — plan: plan-b.md\n");
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside);
    fs.renameSync(b, path.join(outside, "saved"));
    fs.symlinkSync(path.join(outside, "saved"), b);
    fs.rmSync(path.join(outside, "saved/plan-path"));
    expect(script(root, sdd, "sdd-cleanup", "plan-b.md").status).toBe(2);
    expect(fs.existsSync(path.join(outside, "saved/plan-path"))).toBe(false);
    expect(fs.existsSync(path.join(outside, "saved/progress.md"))).toBe(true);
  });

  it("refuses a scoped ledger whose first line identifies a different plan", () => {
    const root = fixture();
    const dir = workspace(root, "plan-a.md");
    fs.writeFileSync(path.join(dir, "progress.md"), "# SDD ledger — plan: plan-b.md\nTask 1: complete\n");
    const result = script(root, sdd, "sdd-workspace", "plan-a.md");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("workspace ledger identifies a different plan");
    expect(fs.readFileSync(path.join(dir, "progress.md"), "utf8")).toContain("plan-b.md");
  });

  it("rejects empty and non-descendant review ranges; writes a real diff to the plan workspace", () => {
    const root = fixture();
    const base = run(root, "git", "rev-parse", "HEAD").stdout.trim();
    fs.writeFileSync(path.join(root, "plan-a.md"), "## Task 1: Updated\n");
    const head = commit(root, "change");
    const okay = script(root, sdd, "review-package", "plan-a.md", base, head);
    expect(okay.status, okay.stderr).toBe(0);
    const dest = path.join(workspace(root, "plan-a.md"), `review-${base.slice(0, 7)}..${head.slice(0, 7)}.diff`);
    expect(fs.readFileSync(dest, "utf8")).toContain("+## Task 1: Updated");
    const empty = script(root, sdd, "review-package", "plan-a.md", head, head);
    expect(empty.status).toBe(3);
    expect(empty.stderr).toContain("empty commit range");
    const reverse = script(root, sdd, "review-package", "plan-a.md", head, base);
    expect(reverse.status).toBe(3);
    expect(reverse.stderr).toContain("not a descendant");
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
  ])("extracts the whole $name brief for both workflows", ({ plan, task, expected, warnOnCut }) => {
    const root = fixture();
    fs.writeFileSync(path.join(root, "plan-a.md"), plan);
    const out = path.join(root, "brief.md");
    const direct = script(root, sdd, "task-brief", "plan-a.md", task, out);
    const started = script(root, inline, "task-start", "plan-a.md", task);
    expect(direct.status, direct.stderr).toBe(0);
    expect(started.status, started.stderr).toBe(0);
    const inlineBrief = path.join(root, ".superpowers/sdd/plan-a", `task-${task}-brief.md`);
    expect([fs.readFileSync(out, "utf8"), fs.readFileSync(inlineBrief, "utf8")]).toEqual([expected, expected]);
    if (warnOnCut) {
      expect(direct.stderr).toContain("ends before");
      expect(started.stderr).toContain("ends before");
    } else {
      expect(direct.stderr).not.toContain("ends before");
      expect(started.stderr).not.toContain("ends before");
    }
  });

  it.each([
    { slot: "plan-a", ledger: "Task 1: complete\n", shadow: false },
    { slot: "plan-a", ledger: "# SDD ledger — plan: plan-a.md\n", shadow: false },
    { slot: "plan-a-docs-2", ledger: "# SDD ledger — plan: docs/plan-a.md\n", shadow: false },
    { slot: "plan-a", ledger: "Task 1: complete\n", shadow: true },
  ])("refreshes an existing default brief in a markerless workspace ($slot, later marker: $shadow)", ({ slot, ledger, shadow }) => {
    const root = fixture(false);
    const plan = slot.endsWith("-2") ? "docs/plan-a.md" : "plan-a.md";
    if (plan.startsWith("docs/")) {
      fs.mkdirSync(path.join(root, "docs"));
      fs.copyFileSync(path.join(root, "plan-a.md"), path.join(root, plan));
      for (const foreign of ["plan-a", "plan-a-docs"]) {
        const dir = path.join(root, ".superpowers/sdd", foreign);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "plan-path"), "foreign.md\n");
      }
    }
    if (shadow) {
      const later = path.join(root, ".superpowers/sdd", `plan-a-${path.basename(root)}`);
      fs.mkdirSync(later, { recursive: true });
      fs.writeFileSync(path.join(later, "plan-path"), "plan-a.md\n");
    }
    const dir = path.join(root, ".superpowers/sdd", slot);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "progress.md"), ledger);
    const out = path.join(dir, "task-1-brief.md");
    fs.writeFileSync(out, "previous\n");
    const result = script(root, sdd, "task-brief", plan, "1");
    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(out, "utf8")).toBe(firstBrief);
    expect(fs.readFileSync(path.join(dir, "plan-path"), "utf8")).toBe(`${plan}\n`);
  });

  it("refuses a brief created during extraction in a markerless workspace", () => {
    const root = fixture(false);
    const dir = path.join(root, ".superpowers/sdd/plan-a");
    const out = path.join(dir, "task-1-brief.md");
    const bin = path.join(root, "bin");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "progress.md"), "Task 1: complete\n");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "awk"), '#!/bin/sh\nprintf rival > "$BRIEF_OUT"\nexec /usr/bin/awk "$@"\n', { mode: 0o755 });
    const result = run(root, "env", `PATH=${bin}${path.delimiter}${process.env.PATH}`, `BRIEF_OUT=${out}`, "bash", path.join(sdd, "task-brief"), "plan-a.md", "1");
    expect(result.status).not.toBe(0);
    expect(fs.readFileSync(out, "utf8")).toBe("rival");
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
    const root = fixture(false);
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

  it.each([
    { kind: "file", explicit: true },
    { kind: "symlink", explicit: true },
    { kind: "file", explicit: false },
    { kind: "symlink", explicit: false },
  ])("refuses a $kind appearing while extracting a new brief (explicit: $explicit)", ({ kind, explicit }) => {
    const root = fixture(false);
    const bin = path.join(root, "bin");
    const out = explicit ? path.join(root, "brief.md") : path.join(workspace(root, "plan-a.md"), "task-1-brief.md");
    const victim = path.join(root, "target.md");
    fs.mkdirSync(bin);
    fs.writeFileSync(victim, "do not change");
    const create = kind === "file" ? 'printf rival > "$BRIEF_OUT"' : 'ln -s "$BRIEF_VICTIM" "$BRIEF_OUT"';
    fs.writeFileSync(path.join(bin, "awk"), `#!/bin/sh\n${create}\nexec /usr/bin/awk "$@"\n`, { mode: 0o755 });
    const args = explicit ? [out] : [];
    const result = run(root, "env", `PATH=${bin}${path.delimiter}${process.env.PATH}`, `BRIEF_OUT=${out}`, `BRIEF_VICTIM=${victim}`, "bash", path.join(sdd, "task-brief"), "plan-a.md", "1", ...args);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(fs.readFileSync(victim, "utf8")).toBe("do not change");
    if (kind === "file") expect(fs.readFileSync(out, "utf8")).toBe("rival");
    else expect(fs.lstatSync(out).isSymbolicLink()).toBe(true);
  });

  it("refuses a new default brief created with its workspace during extraction", () => {
    const root = fixture(false);
    const bin = path.join(root, "bin");
    const dir = path.join(root, ".superpowers/sdd/plan-a");
    const out = path.join(dir, "task-1-brief.md");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "awk"), `#!/bin/sh
mkdir -p "$BRIEF_DIR"
printf 'plan-a.md\\n' > "$BRIEF_DIR/plan-path"
printf rival > "$BRIEF_OUT"
exec /usr/bin/awk "$@"
`, { mode: 0o755 });
    const result = run(root, "env", `PATH=${bin}${path.delimiter}${process.env.PATH}`, `BRIEF_DIR=${dir}`, `BRIEF_OUT=${out}`, "bash", path.join(sdd, "task-brief"), "plan-a.md", "1");
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(fs.readFileSync(out, "utf8")).toBe("rival");
  });

  it.each([false, true])("creates no extra output file during extraction (existing: %s)", (existing) => {
    const root = fixture(false);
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
    const root = fixture(false);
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
    const root = fixture(false);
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
    const root = fixture(false);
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
    const dir = path.join(root, ".superpowers/sdd/plan-a");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "plan-path"), "plan-a.md\n");
    const out = path.join(dir, "task-1-brief.md");
    fs.writeFileSync(out, "previous");
    fs.chmodSync(out, 0o200);
    const before = fs.statSync(out);
    const result = script(root, sdd, "task-brief", "plan-a.md", "1");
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
    const started = script(root, inline, "task-start", "plan-a.md", "1");
    expect(started.status, started.stderr).toBe(0);
    expect(started.stdout).toContain(`brief: ${out}\n`);
  });

  it("reports the line count when a new brief is write-only", () => {
    const root = fixture(false);
    const dir = workspace(root, "plan-a.md");
    const out = path.join(dir, "task-1-brief.md");
    const result = run(root, "bash", "-c", 'umask 0477; exec bash "$@"', "brief-test", path.join(sdd, "task-brief"), "plan-a.md", "1");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(`wrote ${out}: ${firstBrief.split("\n").length - 1} lines\n`);
    expect(fs.statSync(out).mode & 0o7777).toBe(0o200);
  });

  it("creates a new brief like a normal file in the same directory", () => {
    const root = fixture(false);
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
    if (mask === "0377") workspace(root, "plan-a.md");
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
    const root = fixture(false);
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

  it.each([false, true])("does not create a workspace when extraction fails (explicit output: %s)", (explicit) => {
    const root = fixture(false);
    const args = explicit ? [path.join(root, "brief.md")] : [];
    const result = script(root, sdd, "task-brief", "plan-a.md", "99", ...args);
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

  it("uses a counter suffix, an absolute marker for external plans, and linked-worktree isolation", () => {
    const root = fixture();
    for (const name of ["alpha", "beta", "gamma"]) {
      fs.mkdirSync(path.join(root, name));
      fs.writeFileSync(path.join(root, name, "same.md"), "## Task 1: Work\n");
    }
    const first = workspace(root, "alpha/same.md");
    for (const name of ["beta", "gamma"]) {
      fs.mkdirSync(path.join(root, `.superpowers/sdd/same-${name}`), { recursive: true });
      fs.writeFileSync(path.join(root, `.superpowers/sdd/same-${name}/plan-path`), "foreign.md\n");
    }
    const second = workspace(root, "beta/same.md");
    const third = workspace(root, "gamma/same.md");
    expect(new Set([first, second, third]).size).toBe(3);
    expect(second).toMatch(/same-beta-2$/);
    const linked = path.join(root, "linked");
    expect(run(root, "git", "worktree", "add", "-qb", "linked", linked).status).toBe(0);
    fs.copyFileSync(path.join(root, "plan-a.md"), path.join(linked, "plan-a.md"));
    const linkedResult = script(linked, sdd, "sdd-workspace", "plan-a.md");
    expect(linkedResult.status, linkedResult.stderr).toBe(0);
    expect(linkedResult.stdout.trim()).toBe(path.join(linked, ".superpowers/sdd/plan-a"));
    expect(workspace(root, "plan-a.md")).toBe(path.join(root, ".superpowers/sdd/plan-a"));
    expect(run(root, "git", "add", "-A").status).toBe(0);
    expect(run(root, "git", "diff", "--cached", "--name-only").stdout).not.toContain(".superpowers");
  });

  it("records an absolute marker for a plan outside the active git root", () => {
    const root = fixture();
    const other = fixture();
    const plan = path.join(other, "plan-a.md");
    const dir = workspace(root, plan);
    expect(fs.readFileSync(path.join(dir, "plan-path"), "utf8")).toBe(`${plan}\n`);
  });

  it("adopts a markerless scoped ledger but cleanup refuses to delete it", () => {
    const root = fixture();
    const dir = path.join(root, ".superpowers/sdd/plan-a");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "progress.md"), "Task 1: complete\n");
    expect(workspace(root, "plan-a.md")).toBe(dir);
    expect(script(root, sdd, "sdd-cleanup", "plan-a.md").status).toBe(2);
    expect(fs.readFileSync(path.join(dir, "progress.md"), "utf8")).toContain("Task 1");
  });

  it("invokes sibling workspace scripts via bash when executable bits are stripped", () => {
    const root = fixture();
    const copies = path.join(root, "scripts");
    fs.mkdirSync(copies);
    const mirroredSdd = path.join(copies, "subagent-driven-development/scripts");
    const mirroredInline = path.join(copies, "executing-plans/scripts");
    fs.mkdirSync(mirroredSdd, { recursive: true });
    fs.mkdirSync(mirroredInline, { recursive: true });
    for (const name of ["sdd-workspace", "sdd-cleanup", "task-brief", "review-package"]) {
      fs.copyFileSync(path.join(sdd, name), path.join(mirroredSdd, name));
      fs.chmodSync(path.join(mirroredSdd, name), 0o644);
    }
    for (const name of ["task-start", "task-done"]) {
      fs.copyFileSync(path.join(inline, name), path.join(mirroredInline, name));
      fs.chmodSync(path.join(mirroredInline, name), 0o644);
    }
    const brief = run(root, "bash", path.join(mirroredSdd, "task-brief"), "plan-a.md", "1");
    expect(brief.status, brief.stderr).toBe(0);
    const started = run(root, "bash", path.join(mirroredInline, "task-start"), "plan-a.md", "1");
    expect(started.status, started.stderr).toBe(0);
    const base = run(root, "git", "rev-parse", "HEAD").stdout.trim();
    const done = run(root, "bash", path.join(mirroredInline, "task-done"), "plan-a.md", "1", base, "--", "true");
    expect(done.status, done.stderr).toBe(0);
    const dir = workspace(root, "plan-a.md");
    expect(fs.readFileSync(path.join(dir, "task-1-brief.md"), "utf8")).toContain("A-only requirement");
    const cleaned = run(root, "bash", path.join(mirroredSdd, "sdd-cleanup"), "plan-a.md");
    expect(cleaned.status, cleaned.stderr).toBe(0);
    expect(fs.existsSync(dir)).toBe(false);
  });
});

describe("inline task scripts", () => {
  it("requires a base commit before writing a task brief", () => {
    const root = fixture();
    expect(run(root, "git", "checkout", "--orphan", "new-plan").status).toBe(0);
    const result = script(root, inline, "task-start", "plan-a.md", "1");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("base commit");
    expect(fs.existsSync(path.join(root, ".superpowers/sdd"))).toBe(false);
  });

  it("task-start extracts the correct brief and records the exact BASE", () => {
    const root = fixture();
    expect(script(root, inline, "task-start", "plan-a.md").status).toBe(2);
    const base = run(root, "git", "rev-parse", "HEAD").stdout.trim();
    const result = script(root, inline, "task-start", "plan-a.md", "1");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`brief: ${path.join(workspace(root, "plan-a.md"), "task-1-brief.md")}`);
    expect(result.stdout).toContain(`base: ${base}`);
    expect(fs.readFileSync(path.join(workspace(root, "plan-a.md"), "task-1-brief.md"), "utf8")).toContain("A-only requirement");
  });

  it("task-done logs a passing command and ledger range; failing commands never complete", () => {
    const root = fixture();
    const base = run(root, "git", "rev-parse", "HEAD").stdout.trim();
    fs.writeFileSync(path.join(root, "plan-a.md"), "## Task 1: Finished\n");
    const head = commit(root, "implemented");
    const good = script(root, inline, "task-done", "./plan-a.md", "1", base, "--", "sh", "-c", "echo first; echo PASS");
    expect(good.status, good.stderr).toBe(0);
    expect(good.stdout).toContain("PASS");
    const dir = workspace(root, "plan-a.md");
    expect(fs.readFileSync(path.join(dir, "task-1-tests.log"), "utf8")).toBe("first\nPASS\n");
    const ledger = path.join(dir, "progress.md");
    expect(fs.readFileSync(ledger, "utf8").split("\n")[0]).toBe("# SDD ledger — plan: plan-a.md");
    expect(fs.readFileSync(ledger, "utf8")).toContain(`Task 1: complete (commits ${base.slice(0, 7)}..${head.slice(0, 7)}, tests: sh -c 'echo first; echo PASS' → exit 0 — PASS (log: task-1-tests.log))`);
    const bad = script(root, inline, "task-done", "plan-a.md", "2", head, "--", "sh", "-c", "echo FAILED; exit 7");
    expect(bad.status).toBe(7);
    expect(bad.stdout).toContain("FAILED");
    expect(fs.readFileSync(ledger, "utf8")).not.toContain("Task 2: complete");
    expect(script(root, inline, "task-done", "plan-a.md", "2", "missing", "--", "true").status).toBe(2);
    expect(script(root, inline, "task-done", "plan-a.md", "2", head, "--", "true").status).toBe(0);
    expect(fs.readFileSync(ledger, "utf8")).toContain("exit 0 (no output), log: task-2-tests.log");
    expect(run(root, "git", "checkout", "-qb", "divergent", base).status).toBe(0);
    const divergent = commit(root, "other branch");
    expect(run(root, "git", "checkout", "-q", "main").status).toBe(0);
    expect(script(root, inline, "task-done", "plan-a.md", "2", divergent, "--", "true").status).toBe(3);
  });
});
