import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";

// Copilot code review reads skills only from .github/skills, so the repo keeps
// a copy of the shipped security-review skill there for its reviews.
const root = new URL("../../../../", import.meta.url);
const shipped = new URL("packages/superpowers/spider-skills/security-review/SKILL.md", root);
const copy = new URL(".github/skills/security-review/SKILL.md", root);
const instructions = new URL(".github/instructions/security-review.instructions.md", root);

describe("Copilot review skill", () => {
  it("keeps the review copy identical to the shipped security-review skill", () => {
    expect(fs.readFileSync(copy, "utf8"),
      "Refresh the copy: cp packages/superpowers/spider-skills/security-review/SKILL.md .github/skills/security-review/SKILL.md")
      .toBe(fs.readFileSync(shipped, "utf8"));
  });

  it("names only skill files that exist in the review instructions", () => {
    const named = fs.readFileSync(instructions, "utf8").match(/\.github\/skills\/[\w./-]+\/SKILL\.md/g) ?? [];
    expect(named.length).toBeGreaterThan(0);
    for (const file of named) expect(fs.existsSync(fileURLToPath(new URL(file, root))), file).toBe(true);
  });
});
