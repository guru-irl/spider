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
  it("includes the approved pstack guidance immediately after Skills first", () => {
    const expected = `## pstack skills

spider also ships 33 skills adapted from pstack. Use them alongside the
superpowers skills above; they replace none of them.

- \`how\`: how code works, a walkthrough before changing it, or where code should
  live. \`why\`: why code or a decision is the way it is, with cited evidence.
  \`teach\`: explain a body of work so a person understands it; it runs \`how\`
  and \`why\`.
- \`unslop\`: any prose a person will read, your reply included.
  \`technical-writing\`: docs, READMEs, RFCs, PR descriptions and commit
  messages, on top of \`unslop\`. \`bro\`: restate the last message in plain words
  when asked.
- \`show-me-your-work\`: keep its decision log for long, unattended or
  multi-phase work.
- \`principle-*\`: each description says when it applies. When a decision
  matches one, read that skill in full first. In your reply, name each
  principle you applied and the choice it changed.`;
    expect(buildSpiderBlock()).toContain(expected);
    expect(SPIDER_BLOCK_BODY.match(/^## .+$/gm)?.slice(0, 3)).toEqual([
      "## Skills first", "## pstack skills", "## The spider tool",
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
    const runBullet = buildSpiderBlock().split("- `spider run`")[1].split("- `spider todo`")[0].replace(/\s+/g, " ");
    expect(runBullet).toContain("Use one or two words describing the job (e.g. fresh-weights), or a creative name (e.g. spiderman); never cryptic abbreviations (e.g. whst).");
  });

  it("guides asynchronous decisions in the tool section", () => {
    const tools = buildSpiderBlock().split("## The spider tool")[1]?.split("## Escalation")[0]?.replace(/\s+/g, " ");
    expect(tools).toContain("Post a decision instead of asking the same question in chat.");
    expect(tools).toMatch(/Write .*why.* and each .*effect.* so the user can decide without scrolling/u);
    expect(tools).toMatch(/Keep working if you can\. If not, set .*waiting.* and end your turn with one line/u);
  });

  it("directs agents to update status after milestones instead of calling notify", () => {
    const instructions = buildSpiderBlock().replace(/\s+/g, " ");
    expect(instructions).toMatch(/update the status report when a long task starts.*after each milestone.*asked for progress/i);
    expect(instructions).toMatch(/answer progress questions from the report/i);
    expect(instructions).toMatch(/status.*op: "pr".*add.*when you open.*merged or closed.*drop/i);
    expect(instructions).toContain("Use plain words and short bullets, without hashes or jargon.");
    expect(instructions).not.toContain("`spider notify`");
    expect(Buffer.byteLength(buildSpiderBlock())).toBeLessThanOrEqual(8500);
  });

  it("documents removal of obsolete items and safe clear defaults", () => {
    expect(SPIDER_BLOCK_BODY).toContain("`remove`");
    expect(SPIDER_BLOCK_BODY).toMatch(/remove obsolete items with op=remove/i);
    expect(SPIDER_BLOCK_BODY).toMatch(/clear only removes done items unless force:true/i);
  });
});
