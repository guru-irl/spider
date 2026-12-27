import { buildSpiderBlock } from "../agentsmd-content";
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
const skillsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../skills");
const read = (rel: string) => readFileSync(path.join(skillsDir, rel), "utf8");
const AUTOWAKE_SKILLS = [
  "subagent-driven-development/SKILL.md",
  "test-driven-development/SKILL.md",
  "dispatching-parallel-agents/SKILL.md",
  "requesting-code-review/SKILL.md",
];
describe("auto-wake rewrite guard", () => {
  it("subagent-driven-development uses spider run + intercom handoff", () => {
    const md = read("subagent-driven-development/SKILL.md");
    expect(md).toMatch(/spider run/);
    expect(md).toMatch(/handoff:\s*"?intercom"?/);
    expect(md).not.toMatch(/Subagent \(general-purpose\):/);
  });
  it("continues only Ledger work that names the same plan", () => {
    const protocol = read("using-superpowers/references/pi-tools.md").split("## Plan execution")[1] ?? "";
    expect(protocol).toMatch(/match the exact plan path/i);
    expect(protocol).toMatch(/resolve ambiguity before writing/i);
  });
  it("hands off before bulk reads and resumes from the saved plan", () => {
    const controller = read("using-superpowers/SKILL.md");
    const triage = controller.split("</SUBAGENT-STOP>")[1]?.split("<EXTREMELY-IMPORTANT>")[0] ?? "";
    for (const field of [/agent:\s*["']planner["']/, /context:\s*["']fresh["']/, /skill:\s*["']writing-plans["']/]) expect(triage).toMatch(field);
    expect(triage).toMatch(/before bulk reads/i);
    expect(triage).toMatch(/tiny|simple lookup/i);
    expect(triage).toMatch(/existing.*plan|accepted.*plan/i);
    for (const requirement of [/goal/i, /constraints/i, /evidence paths/i, /no.*(?:dumps|full.*conversation)/i]) expect(triage).toMatch(requirement);
    expect(triage).toMatch(/read.*(?:saved|returned).*plan[\s\S]*use.*(?:plan|file)[\s\S]*before implementation/i);
    for (const rel of ["executing-plans/SKILL.md", "subagent-driven-development/SKILL.md"]) {
      expect(read(rel)).toContain("pi-tools.md#plan-execution");
    }
    expect(read("using-superpowers/references/pi-tools.md")).toMatch(/## Plan execution[\s\S]*read the plan[\s\S]*before task 1[\s\S]*before edits, create the evidence directory/i);
    const planner = read("writing-plans/SKILL.md");
    expect(planner.indexOf("delegated child")).toBeGreaterThan(-1);
    expect(planner.indexOf("delegated child")).toBeLessThan(planner.indexOf("## Execution Handoff"));
  });
  it("describes Pi discovery above a non-git directory", () => {
    expect(read("using-superpowers/references/pi-tools.md")).toMatch(/filesystem root when not in a repo/);
    expect(read("using-superpowers/SKILL.md")).toMatch(/filesystem root when not in a repo/);
  });
  it("no auto-wake skill fabricates the old Task/Subagent dispatch syntax", () => {
    for (const rel of AUTOWAKE_SKILLS) {
      const md = read(rel);
      expect(md, rel).not.toMatch(/Subagent \(general-purpose\):/);
    }
  });
});

describe("test-driven-development is spider-native", () => {
  const md = read("test-driven-development/SKILL.md");
  it("runs suites via spider exec and preserves the Iron Law", () => {
    expect(md).toMatch(/spider exec/);
    expect(md).toMatch(/NO PRODUCTION CODE WITHOUT A FAILING TEST FIRST/);
  });
  it("sends the final pipeline report through the result, never child intercom", () => {
    expect(md).toMatch(/\{previous\}/);
    expect(md).toMatch(/cannot message or wake/);
    expect(md).not.toMatch(/wake the next stage \(reviewer\) via intercom/);
    const handoff = md.split("## Handoff on green")[1]?.split("## When Stuck")[0] ?? "";
    expect(handoff).not.toMatch(/via (?:spider message|intercom)/i);
  });
});

describe("configured dispatch instructions", () => {
  const pstack = ["how", "why"].map(skill => `../../pstack/skills/${skill}/SKILL.md`);
  const instructions = [
    "dispatching-parallel-agents/SKILL.md", "executing-plans/SKILL.md", "requesting-code-review/SKILL.md",
    "subagent-driven-development/SKILL.md", "subagent-driven-development/implementer-prompt.md",
    "subagent-driven-development/re-review-prompt.md", "subagent-driven-development/task-reviewer-prompt.md",
    "using-superpowers/SKILL.md", "using-superpowers/references/pi-tools.md", "writing-plans/SKILL.md", "brainstorming/SKILL.md", ...pstack,
  ];
  // Match dispatch fields (including JSON and example placeholders), not mentions of overrides.
  const pin = /provider-qualified|github-copilot\/|\b(?:model|thinking)["'`]?\s*:\s*(?:["'`<\[]|[\w.-]+\/|(?:off|minimal|low|medium|high|xhigh|max)\b)|pass it as `model`/i;
  it("detects pinned examples without rejecting override guidance", () => {
    for (const example of ['model: "other/id"', '"thinking": "low"', 'model: <default>', 'model: [MODEL]', 'model: other/id', 'thinking: low', 'pass it as `model`']) expect(example).toMatch(pin);
    expect('Omit `model` and `thinking` unless requested. Check `spider control models`.').not.toMatch(pin);
  });
  it("keeps managed guidance and all dispatch prompts free of pins", () => {
    expect(buildSpiderBlock()).not.toMatch(pin);
    for (const rel of instructions) expect(read(rel), rel).not.toMatch(pin);
  });
  it("uses a fresh researcher for how without making why dispatch a team", () => {
    const [how, why] = pstack.map(read);
    expect(how).toMatch(/agent:\s*"researcher"/);
    expect(how).toMatch(/context:\s*"fresh"/);
    expect(why).toMatch(/commits and PR discussions/i);
    expect(why).not.toMatch(/spider run|investigator|synthesizer/i);
  });
});

describe("dispatching-parallel-agents is spider-native", () => {
  const md = read("dispatching-parallel-agents/SKILL.md");
  it("uses configured roles and routing instead of model pins", () => {
    expect(md).toMatch(/spider\.subagent_done/);
    const block = buildSpiderBlock();
    const subagentSkill = read("subagent-driven-development/SKILL.md");
    for (const text of [md, subagentSkill]) expect(text).toContain('profile:"complex"');
    expect(block).toContain("Omit `profile`, `model` and `thinking` for automatic routing.");
    expect(block).not.toContain('profile:"complex"');
    for (const text of [md, block, subagentSkill]) {
      expect(text).not.toMatch(/provider-qualified|github-copilot\//);
    }
    const examples = md.split("\n").filter((line) => line.includes('agent: "worker"') && line.includes('task: "Fix'));
    expect(examples.length).toBeGreaterThan(0);
    for (const example of examples) expect(example).not.toMatch(/model:|thinking:/);
  });
});

describe("brainstorming guide", () => {
  it("links the visual companion relative to the skill directory", () => {
    const md = read("brainstorming/SKILL.md");
    expect(md).toContain("[visual-companion.md](visual-companion.md)");
  });
});

describe("requesting-code-review is spider-native", () => {
  const skill = read("requesting-code-review/SKILL.md");
  const tmpl = read("requesting-code-review/code-reviewer.md");
  it("requests review via spider run reviewer role", () => {
    expect(skill).toMatch(/spider run/);
    expect(skill).toMatch(/role:\s*"?reviewer"?|context:\s*"?fresh"?/);
  });
  it("states pipeline ordering, upstream rationalizations and safe worktree cleanup", () => {
    expect(skill).toMatch(/Use a pipeline only when the reviewer's task can be written up front/);
    expect(skill).toMatch(/reviewing the diff inline burns the context window/);
    expect(tmpl).toMatch(/git worktree remove --force/);
  });
  it("template drops old dispatch header and /tmp worktree", () => {
    expect(tmpl).not.toMatch(/Subagent \(general-purpose\):/);
    expect(tmpl).not.toMatch(/\/tmp\/review-/);
  });
});
