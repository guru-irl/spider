import { describe, it, expect } from "vitest";
import { SPIDER_BLOCK_START, SPIDER_BLOCK_END, SPIDER_BLOCK_BODY, buildSpiderBlock } from "../agentsmd-content.js";
describe("spider AGENTS.md block content", () => {
  it("folds skills + tooling + memory discipline", () => {
    expect(SPIDER_BLOCK_BODY).toMatch(/skill/i);
    expect(SPIDER_BLOCK_BODY).toMatch(/spider search/);
    expect(SPIDER_BLOCK_BODY).toMatch(/spider run/);
    expect(SPIDER_BLOCK_BODY).toMatch(/remember/);
    expect(SPIDER_BLOCK_BODY).toMatch(/\.spider\/scratch/);
    expect(SPIDER_BLOCK_BODY).toMatch(/never.*\/tmp/i);
  });
  it("directs agents to search past conversations", () => {
    expect(SPIDER_BLOCK_BODY).toMatch(/spider search` — .*past conversations/);
  });
  it("limits the scratch rule to agent files and leaves product temp handling alone", () => {
    const section = SPIDER_BLOCK_BODY.slice(SPIDER_BLOCK_BODY.indexOf("never /tmp"), SPIDER_BLOCK_BODY.indexOf("## Herdr terminals")).replace(/\s+/g, " ");
    expect(section).toMatch(/files you create as an agent/);
    expect(section).toMatch(/Product code and its tests keep their normal temp handling/);
    expect(section).toMatch(/os\.tmpdir\(\)/);
    expect(section).toMatch(/No `\.spider` path may appear in a product diff/);
  });
  it("includes the approved combined skills guidance before the tools", () => {
    const expected = `## Skills first

You have **superpowers** with \`spider\`. For non-trivial work, load and follow any skill even 1% likely to apply (\`spider skill\` or read \`SKILL.md\`) before replying or asking questions. User instructions take precedence.

- Start with \`brainstorming\` for new behavior or \`systematic-debugging\` for bugs.
- For substantial work, reuse a plan or delegate \`writing-plans\` to a planner. Review it before coding.
- Use \`subagent-driven-development\` and \`test-driven-development\`. See the test fail first.
- Use \`requesting-code-review\`, \`receiving-code-review\`, \`verification-before-completion\` and \`finishing-a-development-branch\`.
- Controllers: delegate research, implementation and review early and often. Ask for summaries and paths, not logs. Check \`spider context\` between milestones. Own decisions, integration and verification.
- Use \`how\`, \`why\` and \`principle-*\` when applicable.
- Use \`unslop\` for all prose and \`bro\` for plain explanations.`;
    expect(buildSpiderBlock()).toContain(expected);
    expect(SPIDER_BLOCK_BODY.match(/^## .+$/gm)?.slice(0, 2)).toEqual([
      "## Skills first", "## The spider tool",
    ]);
  });
  it("stays within the token budget (≤ 8500 chars, markers included)", () => {
    // Herdr's guidance story measures the whole generated block, markers and all.
    expect(buildSpiderBlock().length).toBeLessThanOrEqual(8500);
  });
  it("buildSpiderBlock wraps the body in the delimiters exactly once", () => {
    const b = buildSpiderBlock();
    expect(b.startsWith(SPIDER_BLOCK_START)).toBe(true);
    expect(b.trimEnd().endsWith(SPIDER_BLOCK_END)).toBe(true);
    expect(b.match(/<!-- spider:start -->/g)!.length).toBe(1);
    expect(b.match(/<!-- spider:end -->/g)!.length).toBe(1);
  });

  it("tells agents how to start a terminal on another machine safely", () => {
    const instructions = buildSpiderBlock().split("## Herdr terminals")[1].replace(/\s+/g, " ");
    expect(instructions).toContain("Start terminals on another machine only with `hc run --on <machine> --no-parent`, or use `spider exec` with `on`.");
  });

  it("guides subagent names in the managed run instructions", () => {
    const runBullet = buildSpiderBlock().split("- `spider run`")[1].split("- `spider context`")[0].replace(/\s+/g, " ");
    expect(runBullet).toContain("Use one or two words describing the job (e.g. fresh-weights), or a creative name (e.g. spiderman); never cryptic abbreviations (e.g. whst).");
  });

  it("guides asynchronous decisions in the decisions section", () => {
    const decisions = buildSpiderBlock().split("### Decisions")[1]?.split("## Memory discipline")[0]?.replace(/\s+/g, " ");
    expect(decisions).toContain("Use `bro` for every decision. Don’t repeat the question in chat.");
    expect(decisions).toContain("In `why`, explain the problem, what you found and why it matters.");
    expect(decisions).toContain("In each `effect`, say what changes and what it costs.");
    expect(decisions).toMatch(/Keep working if you can\. If not, set .*waiting.* and end your turn with one line/u);
  });

  it("teaches explicit work, assignment, evidence, and verified delivery", () => {
    const instructions = buildSpiderBlock().replace(/\s+/g, " ");
    expect(instructions).toMatch(/ledger.*explicit.*(commitment|workstream)/i);
    expect(instructions).toMatch(/assign.*(run|worker).*(step|workstream)/i);
    expect(instructions).toMatch(/only the parent (?:edits|changes) or delivers work/i);
    expect(instructions).toMatch(/record.*(evidence|checkpoint)/i);
    expect(instructions).toMatch(/parent.*verif.*deliver/i);
    expect(instructions).toMatch(/merge.*(not|never|does not).*deliver/i);
    expect(instructions).not.toContain("`spider todo`");
    expect(instructions).not.toContain("`/todos`");
    expect(instructions).not.toMatch(/todo.{0,60}(first|before adding)/i);
    expect(instructions).not.toMatch(/\btodos?\b/i);
  });

  it("teaches scoped, bounded reads without following pages automatically", () => {
    const instructions = buildSpiderBlock().replace(/\s+/g, " ");
    expect(instructions).toMatch(/search.*(topic|target)/i);
    expect(instructions).toMatch(/view.*(one|single).*(id|workstream)/i);
    expect(instructions).toMatch(/(five|5).*20.*8\s*KiB/i);
    expect(instructions).toMatch(/one page at a time/i);
    expect(instructions).toMatch(/8\s*KiB text \+ details/i);
    expect(instructions).toMatch(/never (?:auto-follow|automatically follow) (?:a )?(?:cursor|page)/i);
    expect(instructions).toMatch(/filters cannot expand access/i);
  });

  it("explains passive reads, explicit refresh, and the bounded reporter", () => {
    const instructions = buildSpiderBlock().replace(/\s+/g, " ");
    expect(instructions).toMatch(/status.*(view|history).*(passive|do not|never)/i);
    expect(instructions).toMatch(/For progress questions or missed milestones, use `op: "refresh"`/i);
    expect(instructions).toMatch(/reporter.*(read.only|snapshot)/i);
    expect(instructions).toMatch(/ordinary children.*cannot.*status.*decision/i);
    expect(instructions).toMatch(/Milestones trigger reports\. Ordinary progress refreshes a pending report or one at least 30 minutes old\. Startup, resume and compaction do not\./i);
    expect(instructions).toMatch(/status.*op: "pr".*add.*when you open.*merged or closed.*drop/i);
    expect(instructions).not.toContain("`spider notify`");
    expect(Buffer.byteLength(buildSpiderBlock())).toBeLessThanOrEqual(8500);
  });
});
