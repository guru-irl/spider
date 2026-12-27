import { afterEach, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { testScratchPath } from "./testutil.js";

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../skills/subagent-driven-development/scripts/task-brief");
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function extract(plan: string, task: string): string {
  const root = fs.mkdtempSync(testScratchPath("brief-header-"));
  roots.push(root);
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  expect(spawnSync("git", ["init", "-q"], { cwd: root, env }).status).toBe(0);
  expect(spawnSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "--allow-empty", "-qm", "base"], { cwd: root, env }).status).toBe(0);
  fs.writeFileSync(path.join(root, "plan.md"), plan);
  const result = spawnSync("bash", [script, "plan.md", task, "brief.md"], { cwd: root, env, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  return fs.readFileSync(path.join(root, "brief.md"), "utf8");
}

it("keeps the shared header when the plan title begins with a phase", () => {
  const brief = extract("# Phase 3 Implementation Plan\n\n> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.\n\n**Goal:** Keep the service online.\n\n## Global Constraints\nNo data loss.\n\n## Review Focus\nTest recovery.\n\n---\n\n### Task 1: Work\nMake the change.\n\n### Task 2: Next\nOther work.\n", "1");
  expect(brief).toContain("# Phase 3 Implementation Plan");
  expect(brief).toContain("**Goal:** Keep the service online.");
  expect(brief).toContain("No data loss.");
  expect(brief).toContain("Test recovery.");
  expect(brief).toContain("Make the change.");
  expect(brief).not.toContain("Other work.");
  expect(brief).not.toContain("For agentic workers:");
  expect(brief).not.toContain("REQUIRED SUB-SKILL:");
});

it("keeps global constraints after a phase introduction", () => {
  const brief = extract("# Service plan\n\n## Phase 1: Setup\nOnly setup notes.\n\n## Global Constraints\nKeep data.\n\n### Details\nNo downtime.\n\n## Other phase notes\nNot shared.\n\n### Task 1: Prepare\nPrepare files.\n", "1");
  expect(brief).toContain("Keep data.");
  expect(brief).toContain("No downtime.");
  expect(brief).toContain("Prepare files.");
  expect(brief).not.toContain("Only setup notes.");
  expect(brief).not.toContain("Not shared.");
});

it.each(["1", "2"])("keeps global constraints for task %s in sibling phases", (task) => {
  const brief = extract("# Phase 1: First\nPrivate first-phase notes.\n\n## Global Constraints\nKeep data.\n\n## Task 1: One\nFirst work.\n\n# Phase 2: Second\nPrivate second-phase notes.\n\n## Task 2: Two\nSecond work.\n", task);
  expect(brief).toContain("Keep data.");
  expect(brief).toContain(task === "1" ? "First work." : "Second work.");
  expect(brief).not.toContain("Private first-phase notes.");
});

it("prints the shared header once for repeated task numbers", () => {
  const brief = extract("# Service plan\n\n## Global Constraints\nKeep data.\n\n### Task 1: First\nFirst work.\n\n### Task 2: Other\nOther work.\n\n### Task 1: Again\nMore work.\n", "1");
  expect(brief.match(/\*\*From the plan header\.\*\*/g)).toHaveLength(1);
  expect(brief).toContain("First work.");
  expect(brief).toContain("More work.");
  expect(brief).not.toContain("Other work.");
});

it("does not leak an earlier phase introduction into a later task", () => {
  const brief = extract("# Phase 1: First\nPrivate first-phase notes.\n\n## Task 1: One\nFirst work.\n\n# Phase 2: Second\nPrivate second-phase notes.\n\n## Task 2: Two\nSecond work.\n", "2");
  expect(brief).toContain("Second work.");
  expect(brief).not.toContain("Private first-phase notes.");
  expect(brief).not.toContain("Private second-phase notes.");
  expect(brief).not.toContain("First work.");
});

it("keeps shared context but excludes a phase introduction before the first task", () => {
  const brief = extract("# Service plan\n\n**Goal:** Safe rollout.\n\n## Global Constraints\nKeep data.\n\n---\n\n## Phase 1: Setup\nOnly setup notes.\n\n### Task 1: Prepare\nPrepare files.\n", "1");
  expect(brief).toContain("**Goal:** Safe rollout.");
  expect(brief).toContain("Keep data.");
  expect(brief).toContain("Prepare files.");
  expect(brief).not.toContain("Only setup notes.");
});
